# Strike

**Hourly "Will SOL be above $K?" markets on the PREDICT pm-AMM, settled on chain by Pyth, by anyone.**

Strike opens a ladder of short-dated SOL price markets every hour, prices them at the model fair value, lets anyone
trade Higher/Lower in one tap, and settles them with a Solana program that reads the Pyth SOL/USD price published
right after expiry. No admin picks the outcome. Solana devnet, test money only.

- Live app: _see the submission_ (static site, works with a browser burner wallet: nothing to install)
- Built for the Solana Foundation hackathon "Perps and Prediction Markets" (1–8 Dec 2026) and the
  "Best use of the pm-AMM by PREDICT" bounty.

## The problem and the user

Short-dated price bets ("up or down by the hour") are one of the most traded prediction-market formats, and perp
traders want the same thing as a hedge: a fixed, upfront-priced payout if SOL breaks a level within the hour.
Three things make them hard to run on chain:

1. **Someone must quote every strike, every hour.** An order book needs a market maker for each new market.
2. **Ordinary AMMs bleed at expiry.** A constant-product pool or LMSR quoting a binary option loses almost all of
   its liquidity to arbitrage as the outcome becomes certain, so nobody wants to seed an hourly market.
3. **Resolution is a trusted step.** On the pm-AMM, as on most prediction markets, the creator resolves by hand.
   For a price market that is an unnecessary trust assumption: the answer is on chain already.

The user: a SOL trader who wants a one-tap view on the next hour, or a perp holder who wants to cap the next hour's
loss without an options desk.

## How it works

1. **Ladder.** Every hour the keeper opens markets for the expiries one and two hours ahead: strikes at
   spot·e^(k·σ√τ) for k ∈ {−0.8, 0, +0.8}, rounded to $0.10, with σ the realised volatility of the Pyth feed.
2. **Fair seed.** Each market is a pm-AMM binary market created with `initial_price_bps` = P(S_T > K) = N(d₂)
   (zero-drift lognormal), then funded with 100 mUSDC of liquidity in the same transaction.
3. **Trade.** Higher buys YES, Lower buys NO, through `swap` on the pm-AMM with exact quotes; sell any time.
4. **Settle.** The Strike program is the pm-AMM `market.authority` of every Strike market (a program-derived
   address), so only it can resolve them, and it resolves only from the Pyth SOL/USD push account:
   the account address, owner (Pyth receiver), full Wormhole verification, feed id, exponent, a publish time in
   `[expiry, expiry + 600 s]` and a confidence below 1% are all checked on chain. YES if price > strike, else NO.
   Anyone can send the transaction; the keeper does it seconds after the first post-expiry price, and the web app
   has a "Settle now" button. Price, confidence, publish time, slot and the settler are written into the market's
   record account.
5. **Claim.** Winners claim 1 mUSDC per share; the keeper withdraws its liquidity-provider residuals.

```
 keeper (Node) ── create ladder ──▶ Strike program ──CPI(PDA signs)──▶ pm-AMM initialize_market
               └─ deposit liquidity ───────────────────────────────▶ pm-AMM deposit_liquidity
 web app (static) ── Higher / Lower / sell / claim ─────────────────▶ pm-AMM swap / claim_winnings
 anyone ── resolve(market, Pyth SOL/USD account) ──▶ Strike program ──CPI──▶ pm-AMM resolve_market
```

### Why the pm-AMM

The pm-AMM paper (Moallemi and Robinson, Paradigm 2024) builds its curve for outcome tokens on "whether some
underlying random walk (such as … the price of some asset) will be above some value at a particular future
expiration time". That is literally a Strike market: log(S/K) is a random walk, so Gaussian score dynamics hold and
the dynamic pm-AMM with L_t = L₀√(T−t) is the matching liquidity. Its expected loss to arbitrage is constant over the
life of the market and liquidity providers keep about half their capital in expectation, instead of losing nearly
all of it at expiry as in constant-product pools or LMSR. That is what makes it affordable to open fresh markets every
hour with no market maker. An order book needs quotes on every strike; a parimutuel pool gives no price discovery and
no exit before expiry.

Strike uses the pm-AMM as the whole trading engine (create with a custom seed, deposit liquidity, swap in all
directions, resolve, claim winnings, claim LP residuals) and adds what its authors list as missing: an oracle.

### Why Solana

Hourly markets need cheap account creation (about 0.043 SOL of rent per market, measured), sub-second trades for
a one-tap UX, and a price oracle that is itself an account other programs can read in the same transaction: the
Pyth push feed is an on-chain account, so settlement is a pure on-chain check with no off-chain relay.

## Try it in 2 minutes

1. Open the app. A browser wallet is created and funded automatically with 1,000 test mUSDC (pm-AMM faucet) and a
   little devnet SOL for fees (pm-AMM faucet, or the Strike gas station when the faucet is out of SOL).
2. On **Trade**, pick a size and tap **Higher** or **Lower** on any strike.
3. **Portfolio** shows your shares, their value and the payout if right; sell any time before expiry.
4. After the hour, the market settles from Pyth within seconds (**Settled** shows the price, publish time and who
   settled it). Claim on **Portfolio**.
5. **Hedge** sizes a hedge for a perp position; **Stats** shows the numbers, read from chain.

Phantom or Solflare work too (wallet menu, switch the wallet to devnet).

## Run it yourself

```bash
npm install
npm test                         # 11 TypeScript tests (pricing, encoding, decoders)
(cd program && cargo test)       # 8 Rust tests (Pyth parsing, settlement rule, names, record layout)
node scripts/e2e-local.ts        # full cycle on a local validator with the real pm-AMM cloned from devnet
npm run dev                      # web app on http://localhost:5173 (devnet; ?rpc=<url> to override)
npm run keeper                   # the keeper (see below)
```

### The keeper

`npm run keeper` is one process: every 5 s it reads the Pyth account, resolves due markets, opens missing ladders,
collects liquidity after settlement, and serves the gas station. Its state (volatility samples, done list) is in
`keeper/state/`; it is restart-safe (market ids are deterministic, so a restart never opens a duplicate).
Keep it running with any supervisor, e.g. `while true; do npm run keeper; sleep 5; done` in a `tmux` session, or a
systemd user unit. Settings are environment variables at the top of `keeper/keeper.ts` (`CADENCE_SECS`, `HORIZON`,
`LADDER`, `LIQUIDITY_USDC`, `GAS`, …). If it stops, nothing is stuck: anyone can settle from the app.

Building and deploying the program needs the Agave CLI (`cargo build-sbf`, `solana program deploy`).

## Built during the hackathon vs open source used

Written from scratch between 1 Dec 2026 15:30 Sofia time and the deadline (see the commit history):
the Strike program (`program/`), the shared client and pricing math (`shared/`), the keeper (`keeper/`), the web app
(`app/`), and the scripts and tests.

Open-source components used as they are:
- PREDICT pm-AMM program and `@pm-amm/sdk` 0.2.0 (MIT, https://github.com/sparkfun-labs/pm-amm), plus the burner
  wallet kit and quote helpers copied unchanged into `vendor/pm-amm-kit/` (see `SOURCE.md` there).
- Pyth price feeds (on-chain push account), `@solana/web3.js`, `@solana/spl-token`, `@anchor-lang/core`,
  `solana-program` (Rust), React, Vite. ntfy.sh carries gas requests from the app to the keeper.

## Devnet addresses

| What | Address |
|---|---|
| Strike program | `B44oiLnJpiY5B6V1H7WTY2vKtYnYZZYhvfbh6GEFTckc` |
| Strike authority (pm-AMM market authority PDA) | `C3mxkxgc9BSrUTwE81KvbFuPzMVweKVnVoU7XximVmH` |
| Creator-fee account (1% of every trade) | `ApoeooRzYuxZhXzMohqiTzY1EuXBXDKsV3HXJjK7aMkD` |
| Keeper | `7sFYtdtvdurK2C4DxN92FxLdURC3T9vyit1rSvegazpE` |
| pm-AMM program | `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y` |
| Pyth SOL/USD push account | `7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE` |
| mUSDC (collateral) | `3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ` |

Transaction evidence for create → trade → resolve → claim: [`docs/evidence.md`](docs/evidence.md).

## Limits, stated plainly

- Devnet only; the pm-AMM program is not audited (its authors say so) and neither is Strike.
- The Pyth devnet push feed updates about every 32 s (measured), so a settler can pick among the few prices
  published in the 600 s window; the keeper settles on the first. Pyth's off-chain Hermes API needs a key today, so
  posting a historical price for an exact second is not used.
- If nobody settles within 600 s, the creator can settle by hand only after 24 h; such markets are marked
  "creator fallback" in the app.
- Only SOL/USD: the BTC and ETH push accounts on devnet were 4 and 14 days stale when checked.
- The gas station is a convenience for judges (devnet SOL is scarce); it is rate-limited and has no value at risk.

## Licence

MIT
