# Nanopayment Loop

**Autonomous High-Frequency Nanopayment Agent on Arc Testnet**

A production-grade demonstration of machine-to-machine micropayments using Circle Gateway and the x402 protocol.

## Overview

Nanopayment Loop showcases how autonomous agents can reliably perform continuous micro-transactions (as low as 0.0003 USDC) for premium services on Arc — the stablecoin-native Layer 1 blockchain developed by Circle.

## Key Features

- High-frequency autonomous execution loop
- Seamless integration with Circle Gateway + x402 protocol
- Automated balance polling and secure withdrawal
- Robust error handling and retry mechanisms
- Predictable cost structure leveraging Arc’s deterministic finality

## Demo Highlights

- Successfully executed 19+ loops with 100% success rate
- Total spent: ~0.22 USDC
- Real-time nanopayments for compute, data, quote, and agent-task endpoints

## Technology Stack

- TypeScript
- Arc Testnet
- Circle Gateway
- x402 Protocol
- USDC

## Getting Started

1. Clone the repository
2. Copy `.env.example` to `.env` and configure your credentials
3. Install dependencies: `npm install`
4. Run the agent: `ts-node nanopay.ts`

## Repository Structure

- `nanopay.ts` – Main autonomous agent logic
- `config/` – Configuration and environment variables
- `utils/` – Payment, retry, and logging utilities

## Built For

- **The Stablecoin Commerce Stack Challenge 2026**
- Arc Ecosystem by Circle

**Developer:** CT559 (Solo Builder)