/// <reference types="node" />
/**
 * ╔══════════════════════════════════════════════════════════════╗
 *   ARC TESTNET — NANOPAYMENT BOT v3.0 (Single Key Edition)
 *   x402 Protocol + GatewayWallet + Smart Withdraw Strategy
 * ╚══════════════════════════════════════════════════════════════╝
 *
 * Cải tiến so với v2:
 *  - Single private key, số vòng loop tùy chỉnh (mặc định 79)
 *  - Adaptive delay: tự điều chỉnh theo tỷ lệ thất bại
 *  - Smart withdraw: threshold thông minh, batch-ready, retry exponential
 *  - Live progress bar trên terminal
 *  - Emit JSON log file cho dashboard đọc real-time
 */

import { GatewayClient }   from "@circle-fin/x402-batching/client";
import {
  createWalletClient,
  createPublicClient,
  http,
  parseUnits,
  formatUnits,
  erc20Abi,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { arcTestnet }          from "viem/chains";
import * as fs                 from "fs";
import * as path               from "path";

// ══════════════════════════════════════════════
//  HẰNG SỐ MẠNG
// ══════════════════════════════════════════════
const ARC_TESTNET_USDC   = "0x3600000000000000000000000000000000000000" as Address;
const ARC_TESTNET_RPC    = "https://rpc.testnet.arc.network";
const GATEWAY_WALLET     = "0x0077777d7EBA4688BDeF3E311b846F25870A19B9" as Address;
const USDC_DECIMALS      = 6;
const ARCSCAN_TX         = (h: string) => `https://testnet.arcscan.app/tx/${h}`;

const GATEWAY_ABI = [
  {
    name: "availableBalance", type: "function", stateMutability: "view",
    inputs:  [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    name: "deposit", type: "function", stateMutability: "nonpayable",
    inputs: [{ name: "token", type: "address" }, { name: "value", type: "uint256" }],
    outputs: [],
  },
  {
    name: "initiateWithdrawal", type: "function", stateMutability: "nonpayable",
    inputs: [{ name: "token", type: "address" }, { name: "value", type: "uint256" }],
    outputs: [],
  },
] as const;

// ══════════════════════════════════════════════
//  CẤU HÌNH — Chỉnh sửa tại đây
// ══════════════════════════════════════════════
const CFG = {
  // ── Loop ──────────────────────────────────
  ITERATIONS:           79,          // số vòng nanopay (tuỳ chỉnh)
  DELAY_MIN_SEC:         3,          // delay tối thiểu giữa các request (giây)
  DELAY_MAX_SEC:         8,          // delay tối đa
  ADAPTIVE_DELAY:       true,        // true = tăng delay tự động khi fail liên tiếp

  // ── Deposit ───────────────────────────────
  DEPOSIT_AMOUNT_USDC:  "1.5",       // USDC deposit mỗi lần
  DEPOSIT_THRESHOLD:    parseUnits("0.3", USDC_DECIMALS),  // deposit khi available < 0.3

  // ── Smart Withdraw ─────────────────────────
  // Ngưỡng thông minh: chỉ rút khi accumulated earnings đáng kể
  WITHDRAW_MIN_USDC:    parseUnits("0.05", USDC_DECIMALS), // bỏ qua nếu < 0.05 USDC
  WITHDRAW_THRESHOLD:   parseUnits("0.10", USDC_DECIMALS), // rút khi available > 0.10 USDC
  WITHDRAW_PERCENT:     85,          // rút 85% available (giữ 15% cho gas buffer)
  WITHDRAW_RETRIES:      4,          // số lần retry
  WITHDRAW_BASE_WAIT_MS: 3_000,      // base wait cho exponential backoff (ms)

  // ── Poll trước withdraw ───────────────────
  POLL_RETRIES:          6,
  POLL_INTERVAL_MS:      5_000,

  // ── JSON log ─────────────────────────────
  LOG_FILE:             "./nanopay-session.json",  // dashboard đọc file này
} as const;

// ══════════════════════════════════════════════
//  ENDPOINTS
// ══════════════════════════════════════════════
const ENDPOINTS: Array<{ path: string; method: "GET" | "POST"; body?: Record<string, unknown> }> = [
  { path: "/api/premium/quote",      method: "GET" },
  { path: "/api/premium/dataset",    method: "GET" },
  { path: "/api/premium/agent-task", method: "GET" },
  { path: "/api/premium/compute",    method: "POST",
    body: { text: "Arc Testnet nanopayment bot v3 - single key optimized." } },
];

// ══════════════════════════════════════════════
//  LOGGER & COLORS
// ══════════════════════════════════════════════
const C = {
  reset: "\x1b[0m", bold: "\x1b[1m", dim: "\x1b[2m",
  cyan: "\x1b[36m", green: "\x1b[32m", yellow: "\x1b[33m",
  red: "\x1b[31m",  magenta: "\x1b[35m", blue: "\x1b[34m",
  gray: "\x1b[90m", white: "\x1b[97m",
};

type Level = "info" | "ok" | "warn" | "err" | "tx" | "dbg";

const LEVEL_META: Record<Level, { icon: string; color: string }> = {
  info: { icon: "··", color: C.cyan    },
  ok:   { icon: "✓ ", color: C.green   },
  warn: { icon: "⚠ ", color: C.yellow  },
  err:  { icon: "✗ ", color: C.red     },
  tx:   { icon: "Ξ ", color: C.magenta },
  dbg:  { icon: "» ", color: C.gray    },
};

function ts(): string {
  return new Date().toLocaleTimeString("vi-VN", { hour12: false });
}

function log(lvl: Level, msg: string, sub?: string): void {
  const { icon, color } = LEVEL_META[lvl];
  process.stdout.write(`${C.gray}${ts()}${C.reset} ${color}${icon} ${msg}${C.reset}\n`);
  if (sub) process.stdout.write(`${C.gray}     └ ${sub}${C.reset}\n`);
}

function banner(text: string): void {
  const line = "═".repeat(62);
  console.log(`\n${C.blue}╔${line}╗`);
  const pad = Math.max(0, 62 - text.length);
  const l = Math.floor(pad / 2), r = pad - l;
  console.log(`║${" ".repeat(l)}${C.bold}${C.white}${text}${C.reset}${C.blue}${" ".repeat(r)}║`);
  console.log(`╚${line}╝${C.reset}\n`);
}

function sep(label?: string): void {
  if (!label) { console.log(`${C.blue}${"─".repeat(64)}${C.reset}`); return; }
  const pad = Math.max(0, 60 - label.length);
  const l = Math.floor(pad / 2), r = pad - l;
  console.log(`\n${C.blue}┌${"─".repeat(l)} ${C.bold}${label}${C.reset}${C.blue} ${"─".repeat(r)}┐${C.reset}`);
}

// ══════════════════════════════════════════════
//  PROGRESS BAR
// ══════════════════════════════════════════════
function renderProgress(current: number, total: number, ok: number, fail: number): void {
  const W = 40;
  const pct = Math.round((current / total) * 100);
  const filled = Math.round((current / total) * W);
  const bar = `${"█".repeat(filled)}${"░".repeat(W - filled)}`;
  const successRate = current > 0 ? Math.round((ok / current) * 100) : 0;
  process.stdout.write(
    `\r${C.cyan}[${bar}]${C.reset} ${C.bold}${pct}%${C.reset} ` +
    `${current}/${total}  ${C.green}✓${ok}${C.reset} ${C.red}✗${fail}${C.reset} ` +
    `${C.yellow}SR:${successRate}%${C.reset}   `
  );
}

// ══════════════════════════════════════════════
//  JSON LOG (cho dashboard)
// ══════════════════════════════════════════════
interface SessionLog {
  startedAt:    string;
  updatedAt:    string;
  address:      string;
  iterations:   number;
  completed:    number;
  successCount: number;
  failCount:    number;
  depositUsdc:  string;
  withdrawUsdc: string;
  withdrawStatus: string;
  withdrawTx?:  string;
  events:       Array<{
    time:     string;
    iter:     number;
    endpoint: string;
    status:   "ok" | "fail";
    amount?:  string;
    txId?:    string;
    error?:   string;
  }>;
  config: typeof CFG;
}

let sessionLog: SessionLog;

function writeLog(): void {
  try {
    fs.writeFileSync(CFG.LOG_FILE, JSON.stringify(sessionLog, null, 2), "utf-8");
  } catch { /* non-fatal */ }
}

// ══════════════════════════════════════════════
//  UTILITIES
// ══════════════════════════════════════════════
function shortAddr(a: string): string { return `${a.slice(0, 6)}…${a.slice(-4)}`; }

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function adaptiveDelay(
  consecutiveFails: number,
  minSec: number,
  maxSec: number,
): Promise<void> {
  // Tăng delay tuyến tính theo số fail liên tiếp (tối đa gấp 3×)
  const multiplier = CFG.ADAPTIVE_DELAY ? Math.min(1 + consecutiveFails * 0.4, 3.0) : 1;
  const ms = (Math.random() * (maxSec - minSec) + minSec) * 1000 * multiplier;
  if (consecutiveFails > 0) {
    log("dbg", `Adaptive delay: ${(ms / 1000).toFixed(1)}s (fail×${consecutiveFails})`);
  }
  await sleep(ms);
}

// ══════════════════════════════════════════════
//  AUTO-DETECT SELLER API
// ══════════════════════════════════════════════
async function detectSellerApi(): Promise<string> {
  const ports = [3000, 4021, 5173, 8080, 3001, 4000];
  for (const port of ports) {
    const base = `http://localhost:${port}`;
    try {
      const r = await fetch(`${base}/api/premium/quote`, {
        method: "HEAD",
        signal: AbortSignal.timeout(1500),
      });
      if (r.status !== 404 && r.status < 500) {
        log("ok", `Seller API tìm thấy tại cổng ${port}`, base);
        return base;
      }
    } catch { /* tiếp tục */ }
  }
  const fallback = "http://localhost:3000";
  log("warn", `Fallback về ${fallback}`);
  return fallback;
}

// ══════════════════════════════════════════════
//  SMART WITHDRAW
//
//  Chiến lược:
//  1. Poll availableBalance (SDK gateway.getBalances nếu có, không thì contract)
//  2. Chỉ rút khi balance vượt WITHDRAW_THRESHOLD
//  3. Giữ lại 15% làm buffer cho gas/fee sau này
//  4. Exponential backoff khi retry
// ══════════════════════════════════════════════
async function smartWithdraw(
  publicClient:  ReturnType<typeof createPublicClient>,
  walletClient:  ReturnType<typeof createWalletClient>,
  address:       Address,
  gateway:       InstanceType<typeof GatewayClient>,
): Promise<{ withdrawn: bigint; status: "ok" | "skipped" | "failed"; txHash?: string }> {

  log("info", "Smart Withdraw — đang poll balance...");

  // ── Poll balance (SDK ưu tiên, fallback contract) ──
  let available = 0n;
  for (let attempt = 1; attempt <= CFG.POLL_RETRIES; attempt++) {
    try {
      // Thử SDK trước
      try {
        const balances = await (gateway as any).getBalances?.();
        if (balances?.available) {
          available = parseUnits(balances.available.toString(), USDC_DECIMALS);
          log("dbg", `SDK balance poll #${attempt}: ${balances.available} USDC`);
          break;
        }
      } catch { /* SDK method không có, fallback */ }

      // Fallback: đọc contract
      const raw = await publicClient.readContract({
        address: GATEWAY_WALLET, abi: GATEWAY_ABI,
        functionName: "availableBalance", args: [address],
      });
      available = raw as bigint;
      log("dbg", `Contract balance poll #${attempt}: ${formatUnits(available, USDC_DECIMALS)} USDC`);
      if (available > 0n) break;
    } catch (e) {
      log("warn", `Poll #${attempt} lỗi`, e instanceof Error ? e.message : String(e));
    }
    if (attempt < CFG.POLL_RETRIES) await sleep(CFG.POLL_INTERVAL_MS);
  }

  log("info", `Available balance: ${formatUnits(available, USDC_DECIMALS)} USDC`);

  // ── Kiểm tra threshold ──
  if (available < CFG.WITHDRAW_MIN_USDC) {
    log("warn", `Balance < ${formatUnits(CFG.WITHDRAW_MIN_USDC, USDC_DECIMALS)} USDC — bỏ qua rút`);
    return { withdrawn: 0n, status: "skipped" };
  }
  if (available < CFG.WITHDRAW_THRESHOLD) {
    log("info", `Balance ${formatUnits(available, USDC_DECIMALS)} < threshold ${formatUnits(CFG.WITHDRAW_THRESHOLD, USDC_DECIMALS)} — bỏ qua rút (chờ tích lũy thêm)`);
    return { withdrawn: 0n, status: "skipped" };
  }

  // ── Tính số tiền rút ──
  const withdrawAmt = (available * BigInt(CFG.WITHDRAW_PERCENT)) / 100n;
  log("info",
    `Rút ${CFG.WITHDRAW_PERCENT}% = ${formatUnits(withdrawAmt, USDC_DECIMALS)} USDC`,
    `Giữ lại buffer: ${formatUnits(available - withdrawAmt, USDC_DECIMALS)} USDC`,
  );

  // ── Thử SDK withdraw trước ──
  for (let attempt = 1; attempt <= CFG.WITHDRAW_RETRIES; attempt++) {
    try {
      // Ưu tiên SDK method
      try {
        const wResult = await (gateway as any).withdraw?.(formatUnits(withdrawAmt, USDC_DECIMALS));
        if (wResult?.success || wResult?.transaction) {
          log("ok", `Withdraw OK (SDK)`, `TX: ${wResult.transaction ?? "pending"}`);
          log("tx", `ArcScan: ${ARCSCAN_TX(wResult.transaction ?? "")}`);
          return { withdrawn: withdrawAmt, status: "ok", txHash: wResult.transaction };
        }
      } catch { /* SDK method không có, dùng contract */ }

      // Fallback: initiateWithdrawal contract
      const txHash = await walletClient.writeContract({
        address: GATEWAY_WALLET, abi: GATEWAY_ABI,
        functionName: "initiateWithdrawal",
        args: [ARC_TESTNET_USDC, withdrawAmt],
      });

      // Exponential backoff wait
      const waitMs = Math.min(CFG.WITHDRAW_BASE_WAIT_MS * Math.pow(2, attempt - 1), 30_000);
      log("dbg", `Chờ receipt (${(waitMs / 1000).toFixed(0)}s)...`);
      await publicClient.waitForTransactionReceipt({ hash: txHash, timeout: 60_000 });

      log("ok", `Withdraw OK — ${formatUnits(withdrawAmt, USDC_DECIMALS)} USDC`,
        `TX: ${txHash}`);
      log("tx", `ArcScan: ${ARCSCAN_TX(txHash)}`);
      return { withdrawn: withdrawAmt, status: "ok", txHash };

    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log("warn", `Withdraw attempt #${attempt} thất bại`, msg.slice(0, 150));
      if (attempt < CFG.WITHDRAW_RETRIES) {
        const backoff = CFG.WITHDRAW_BASE_WAIT_MS * Math.pow(2, attempt);
        log("dbg", `Exponential backoff: ${(backoff / 1000).toFixed(1)}s`);
        await sleep(backoff);
      }
    }
  }

  log("err", `Withdraw thất bại sau ${CFG.WITHDRAW_RETRIES} lần thử`);
  return { withdrawn: 0n, status: "failed" };
}

// ══════════════════════════════════════════════
//  MAIN PROCESS
// ══════════════════════════════════════════════
async function run(privateKey: Hex, sellerBase: string): Promise<void> {
  const account      = privateKeyToAccount(privateKey);
  const address      = account.address;
  const transport    = http(ARC_TESTNET_RPC);
  const publicClient = createPublicClient({ chain: arcTestnet, transport });
  const walletClient = createWalletClient({ account, chain: arcTestnet, transport });
  const gateway      = new GatewayClient({ chain: "arcTestnet", privateKey });

  banner(`ARC NANOPAY BOT v3.0 — ${shortAddr(address)}`);

  // ── Init session log ──
  sessionLog = {
    startedAt:      new Date().toISOString(),
    updatedAt:      new Date().toISOString(),
    address,
    iterations:     CFG.ITERATIONS,
    completed:      0,
    successCount:   0,
    failCount:      0,
    depositUsdc:    "0",
    withdrawUsdc:   "0",
    withdrawStatus: "pending",
    events:         [],
    config:         CFG,
  };
  writeLog();

  // ── Kiểm tra số dư ──
  sep("KIỂM TRA SỐ DƯ");
  const [usdcBal, availBefore] = await Promise.allSettled([
    publicClient.readContract({ address: ARC_TESTNET_USDC, abi: erc20Abi, functionName: "balanceOf", args: [address] }),
    publicClient.readContract({ address: GATEWAY_WALLET, abi: GATEWAY_ABI, functionName: "availableBalance", args: [address] }),
  ]).then(([u, a]) => [
    u.status === "fulfilled" ? (u.value as bigint) : 0n,
    a.status === "fulfilled" ? (a.value as bigint) : 0n,
  ]);

  log("info", `Ví USDC:         ${formatUnits(usdcBal, USDC_DECIMALS)} USDC`);
  log("info", `Gateway available: ${formatUnits(availBefore, USDC_DECIMALS)} USDC`);

  // ── Deposit nếu cần ──
  let depositedUsdc = "0";
  if (availBefore <= CFG.DEPOSIT_THRESHOLD) {
    sep("DEPOSIT");
    const depositAmt = parseUnits(CFG.DEPOSIT_AMOUNT_USDC, USDC_DECIMALS);
    if (usdcBal < depositAmt) {
      log("warn", `Không đủ USDC để deposit (cần ${CFG.DEPOSIT_AMOUNT_USDC}, có ${formatUnits(usdcBal, USDC_DECIMALS)})`);
    } else {
      try {
        log("info", `Approve ${CFG.DEPOSIT_AMOUNT_USDC} USDC...`);
        const approveTx = await walletClient.writeContract({
          address: ARC_TESTNET_USDC, abi: erc20Abi,
          functionName: "approve", args: [GATEWAY_WALLET, depositAmt],
        });
        await publicClient.waitForTransactionReceipt({ hash: approveTx, timeout: 60_000 });
        log("ok", "Approve thành công");

        log("info", `Deposit ${CFG.DEPOSIT_AMOUNT_USDC} USDC vào Gateway...`);
        const depositTx = await walletClient.writeContract({
          address: GATEWAY_WALLET, abi: GATEWAY_ABI,
          functionName: "deposit", args: [ARC_TESTNET_USDC, depositAmt],
        });
        await publicClient.waitForTransactionReceipt({ hash: depositTx, timeout: 60_000 });
        depositedUsdc = CFG.DEPOSIT_AMOUNT_USDC;
        sessionLog.depositUsdc = depositedUsdc;
        log("ok", `Deposit OK — ${CFG.DEPOSIT_AMOUNT_USDC} USDC`, `TX: ${depositTx}`);
        log("tx", `ArcScan: ${ARCSCAN_TX(depositTx)}`);
      } catch (err: unknown) {
        log("err", "Deposit thất bại", err instanceof Error ? err.message : String(err));
      }
    }
  } else {
    log("info", `Gateway balance đủ (${formatUnits(availBefore, USDC_DECIMALS)}) — bỏ qua deposit`);
  }

  // ── Nanopayment Loop ──
  sep(`NANOPAYMENT LOOP — ${CFG.ITERATIONS} vòng`);
  console.log(); // dòng trống cho progress bar

  let successCount      = 0;
  let failCount         = 0;
  let consecutiveFails  = 0;

  for (let i = 1; i <= CFG.ITERATIONS; i++) {
    const ep  = ENDPOINTS[Math.floor(Math.random() * ENDPOINTS.length)];
    const url = `${sellerBase}${ep.path}`;
    const now = new Date().toISOString();

    renderProgress(i - 1, CFG.ITERATIONS, successCount, failCount);

    try {
      const result = await gateway.pay(url, { method: ep.method, body: ep.body });
      successCount++;
      consecutiveFails = 0;

      sessionLog.events.push({
        time: now, iter: i, endpoint: ep.path, status: "ok",
        amount: result.formattedAmount ?? undefined,
        txId:   result.transaction   ?? undefined,
      });
      // Ghi chú dọc bên dưới progress bar
      process.stdout.write(`\n`);
      log("tx", `[${i}/${CFG.ITERATIONS}] ${ep.path} ✓ ${result.formattedAmount ?? ""} USDC`);
      if (result.transaction) log("dbg", `TX: ${result.transaction}`);

    } catch (err: unknown) {
      failCount++;
      consecutiveFails++;
      const msg = err instanceof Error ? err.message : String(err);

      sessionLog.events.push({
        time: now, iter: i, endpoint: ep.path, status: "fail",
        error: msg.slice(0, 200),
      });
      process.stdout.write(`\n`);
      log("warn", `[${i}/${CFG.ITERATIONS}] ${ep.path} ✗`, msg.slice(0, 120));
    }

    sessionLog.completed   = i;
    sessionLog.successCount = successCount;
    sessionLog.failCount   = failCount;
    sessionLog.updatedAt   = new Date().toISOString();
    writeLog();

    if (i < CFG.ITERATIONS) {
      await adaptiveDelay(consecutiveFails, CFG.DELAY_MIN_SEC, CFG.DELAY_MAX_SEC);
    }
  }

  renderProgress(CFG.ITERATIONS, CFG.ITERATIONS, successCount, failCount);
  console.log("\n");

  const sr = CFG.ITERATIONS > 0 ? ((successCount / CFG.ITERATIONS) * 100).toFixed(1) : "0";
  log(successCount >= failCount ? "ok" : "warn",
    `Loop kết thúc: ${successCount} OK / ${failCount} FAIL — Success rate: ${sr}%`);

  // ── Smart Withdraw ──
  sep("SMART WITHDRAW");
  const wRes = await smartWithdraw(publicClient, walletClient, address, gateway);

  sessionLog.withdrawUsdc   = formatUnits(wRes.withdrawn, USDC_DECIMALS);
  sessionLog.withdrawStatus = wRes.status;
  sessionLog.withdrawTx     = wRes.txHash;
  sessionLog.updatedAt      = new Date().toISOString();
  writeLog();

  // ── Tổng kết ──
  sep("TỔNG KẾT");
  console.log(`
  ${C.bold}Địa chỉ ví  :${C.reset} ${address}
  ${C.bold}Iterations  :${C.reset} ${CFG.ITERATIONS}
  ${C.bold}Thành công  :${C.reset} ${C.green}${successCount}${C.reset}
  ${C.bold}Thất bại    :${C.reset} ${C.red}${failCount}${C.reset}
  ${C.bold}Success rate:${C.reset} ${sr}%
  ${C.bold}Đã deposit  :${C.reset} ${depositedUsdc} USDC
  ${C.bold}Đã rút      :${C.reset} ${formatUnits(wRes.withdrawn, USDC_DECIMALS)} USDC [${wRes.status}]
  ${C.bold}Log file    :${C.reset} ${path.resolve(CFG.LOG_FILE)}
  ${C.bold}Explorer    :${C.reset} https://testnet.arcscan.app
  `);

  log("ok", "Hoàn thành! Dashboard đọc log tại: " + CFG.LOG_FILE);
}

// ══════════════════════════════════════════════
//  ENTRY POINT
// ══════════════════════════════════════════════
async function main(): Promise<void> {
  // 1. Đọc private key từ biến môi trường hoặc file
  let privateKey: Hex | undefined;

  const envKey = process.env["PRIVATE_KEY"] ?? process.env["BUYER_PRIVATE_KEY"];
  if (envKey) {
    const k = envKey.trim();
    privateKey = (k.startsWith("0x") ? k : `0x${k}`) as Hex;
    log("ok", "Private key nạp từ biến môi trường");
  } else {
    // Đọc từ file (lấy key đầu tiên hợp lệ)
    const keyFile =
      process.env["KEY_FILE"] ??
      `${process.env["USERPROFILE"] ?? process.env["HOME"] ?? ""}/.secrets/nanopay_keys.txt`;
    const resolved = path.resolve(keyFile);
    if (!fs.existsSync(resolved)) {
      log("err", `Không tìm thấy file key: ${resolved}`);
      log("err", "Set PRIVATE_KEY=0x... hoặc KEY_FILE=/path/to/keys.txt");
      process.exit(1);
    }
    const lines = fs.readFileSync(resolved, "utf-8")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith("#"))
      .map((l) => (l.startsWith("0x") ? l : `0x${l}`) as Hex)
      .filter((k) => /^0x[0-9a-fA-F]{64}$/.test(k));

    if (lines.length === 0) {
      log("err", "Không có private key hợp lệ trong file");
      process.exit(1);
    }
    privateKey = lines[0]; // Single key — chỉ dùng key đầu tiên
    log("ok", `Private key nạp từ file: ${resolved}`);
    if (lines.length > 1) {
      log("warn", `File có ${lines.length} key — chỉ dùng key đầu tiên (single-key mode)`);
    }
  }

  if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) {
    log("err", "Private key không hợp lệ (phải là 64 ký tự hex)");
    process.exit(1);
  }

  // 2. Detect seller API
  const sellerBase = await detectSellerApi();

  // 3. In cấu hình
  sep("CẤU HÌNH");
  log("info", `Chain          : Arc Testnet (ID: 5042002)`);
  log("info", `RPC            : ${ARC_TESTNET_RPC}`);
  log("info", `Gateway Wallet : ${GATEWAY_WALLET}`);
  log("info", `Seller API     : ${sellerBase}`);
  log("info", `Iterations     : ${CFG.ITERATIONS} vòng`);
  log("info", `Delay          : ${CFG.DELAY_MIN_SEC}–${CFG.DELAY_MAX_SEC}s (adaptive: ${CFG.ADAPTIVE_DELAY})`);
  log("info", `Withdraw       : ${CFG.WITHDRAW_PERCENT}% khi > ${formatUnits(CFG.WITHDRAW_THRESHOLD, USDC_DECIMALS)} USDC`);

  // 4. Chạy
  await run(privateKey, sellerBase);
}

main().catch((err) => {
  log("err", "Lỗi chương trình", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
