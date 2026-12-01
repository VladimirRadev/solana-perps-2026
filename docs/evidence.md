# Devnet evidence

**Status (1 Dec 2026, 20:05 Sofia): pending.** The Strike program is built (57 KB) and tested, but not yet deployed to
devnet: deployment needs about 0.85 devnet SOL and the keeper about 0.045 SOL per market, and no devnet SOL source
was available to an automated agent on 1 Dec (RPC airdrop closed with HTTP 410, every proof-of-work faucet empty,
the pm-AMM faucet's SOL drip answering `"solSkipped":"reserve"`, faucet.solana.com asking agents not to use it).

The full create → trade → resolve → claim cycle against the real pm-AMM program (cloned from devnet into a local
validator) is recorded in [`e2e-local.md`](e2e-local.md).

Once devnet SOL arrives this file is regenerated from the keeper's and the test trader's logs with
`node scripts/evidence.ts` (after `npm run keeper` and `node scripts/devnet-trader.ts`).
