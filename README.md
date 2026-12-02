# Strike

**Hourly "Will SOL be above $K?" markets on the PREDICT pm-AMM, settled on chain by Pyth, by anyone.**

Strike opens a ladder of short-dated SOL price markets every hour, prices them at the model fair value, lets anyone
trade Higher/Lower in one tap, and settles them with a Solana program that reads the Pyth SOL/USD price published
right after expiry. No admin picks the outcome. Solana devnet, test money only.

- Live app: https://vladimirradev.github.io/solana-perps-2026/ (static site on Solana devnet, works with a browser
  burner wallet: nothing to install)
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
   (zero-drift lognormal), then funded with 250 mUSDC of liquidity in the same transaction.
3. **Trade.** Higher buys YES, Lower buys NO, through `swap` on the pm-AMM with exact quotes; sell any time.
4. **Settle.** The Strike program is the pm-AMM `market.authority` of every Strike market (a program-derived
   address), so only it can resolve them, and it resolves only from the Pyth SOL/USD push account:
   the account address, owner (Pyth receiver), full Wormhole verification, feed id, exponent, a publish time in
   `[expiry, expiry + 60 s]` and a confidence below 1% are all checked on chain. YES if price > strike, else NO.
   Anyone can send the transaction; the keeper polls the price account every 2 s from just before expiry and sends
   it as soon as the first post-expiry price is on chain, and the web app
   has a "Settle now" button. Price, confidence, publish time, slot and the settler are written into the market's
   record account. If nobody settles inside the window, only the market's creator can settle it, by hand, from
   15 minutes after expiry (see Limits); such markets are flagged "manual".
5. **Claim.** Winners claim 1 mUSDC per share; the keeper withdraws its liquidity-provider residuals.

Creating a market is permissionless too: any wallet can call the Strike program's `CreateMarket` with an expiry
(whole minute, 5 minutes to 30 days ahead), a strike (whole cents) and a seed (1–99%). The program builds the market
name on chain from the strike and expiry, so a market can never be labelled differently from how it settles.
The app lists only the keeper's markets (filtered by the creator field of the record), so nobody can fill the board
with odd strikes; anyone's market still settles from Pyth the same way. Sending lamports to a market's predictable
record address first does not block creation: the program then tops it up, allocates and assigns it.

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

Hourly markets need cheap account creation (about 0.029 SOL of rent and fees per market, measured on devnet), sub-second trades for
a one-tap UX, and a price oracle that is itself an account other programs can read in the same transaction: the
Pyth push feed is an on-chain account, so settlement is a pure on-chain check with no off-chain relay.

## Try it in 2 minutes

1. Open the app. A browser wallet is created and funded automatically with 1,000 test mUSDC (pm-AMM faucet) and a
   little devnet SOL for fees (pm-AMM faucet, or the Strike gas station when the faucet is out of SOL).
2. On **Trade**, pick a size and tap **Higher** or **Lower** on any strike.
3. **Portfolio** shows your shares, their value and the payout if right; sell any time before expiry.
4. After the hour, the market settles from Pyth within about 35 seconds: the first Pyth update after expiry (about
   every 32 s on devnet) plus the keeper's 2 s poll. **Settled** shows the price, publish time and who settled it. Claim on
   **Portfolio**.
5. **Hedge** sizes a hedge for a perp position; **Stats** shows the numbers, read from chain.

Phantom or Solflare work too (wallet menu, switch the wallet to devnet).

## Run it yourself

```bash
npm install
npm test                         # 26 TypeScript tests (pricing, hedge, encoding, decoders, keeper rules)
(cd program && cargo test)       # 10 Rust tests (Pyth parsing, settlement and manual rules, names, record layout)
node scripts/e2e-local.ts        # full cycle + every account check, on a local validator with the real pm-AMM
npm run dev                      # web app on http://localhost:5173 (devnet; ?rpc=<url> to override)
npm run keeper                   # the keeper (see below)
```

### The keeper

`npm run keeper` is one process with three timers. Every 5 s it reads the Pyth account, opens the strike ladder for
upcoming expiries, collects its liquidity from settled markets, settles by hand any of its markets that missed the
oracle window (from 15 min after expiry), and once an hour tops up its mUSDC from the pm-AMM faucet. Every 2 s, from
5 s before one of its expiries until the 60 s window closes, it reads the Pyth account and settles as soon as a price
published after expiry is on chain. Every 10 s it answers gas requests. Its state (volatility samples, done lists, event log) is in `keeper/state/`. It is restart-safe: before
opening a strike it checks its own on-chain records for that (expiry, strike), so a restart never opens a duplicate,
and a strike whose creation failed is retried on the next tick. Other people's markets at the same expiry do not
block the ladder, and market ids are random 64-bit numbers, so nobody can take one in advance.

`npm run keeper:forever` wraps it in a restart loop that logs to `keeper/state/keeper.log`; start it detached with
`setsid nohup scripts/keeper-forever.sh >/dev/null 2>&1 &` (or in `tmux`, or as a systemd user unit). To survive a
machine restart, add `@reboot cd <repo> && scripts/keeper-forever.sh` to the user crontab; the loop is single-instance,
so a second start exits at once. Settings are
environment variables at the top of `keeper/keeper.ts`: `CADENCE_SECS` (3600), `HORIZON` (2 expiries ahead),
`LADDER` (−0.8,0,0.8), `LIQUIDITY_USDC` (250), `GAS` (1), `GAS_LAMPORTS` (0.05 SOL), `GAS_PER_HOUR` (20),
`GAS_SHARE` (0.5), `RPC_URL`,
and the budget settings `COST_SOL` (SOL per market) and `UNTIL` (end of judging).

**Budget pacing.** Devnet SOL is scarce, so before each expiry the keeper divides its spare SOL by the cost of one
market times the hourly expiries left until `UNTIL`. With enough for three markets per expiry it opens the full
ladder; with enough for one, only the at-the-money strike; with less, one strike on every 2nd, 3rd, … hour (and
opens it early enough that a market is always open). Extra SOL sent to the keeper widens the ladder again by itself.
If the keeper stops, open markets run to expiry and anyone can still settle them from the app during the 60 s
window after expiry. Once that window has passed without a settlement, only the creator's key can settle (manually),
so the keeper's markets then wait until the keeper is back; it settles them on its first tick.

**Gas station.** The pm-AMM faucet funds burner wallets with mUSDC, but its devnet SOL drip was empty on 1 Dec
(`"solSkipped":"reserve"`), and a wallet without SOL cannot pay fees. The app then posts the burner's address to the
public ntfy.sh topic in `shared/strike.ts`; the keeper sends that wallet 0.05 devnet SOL (enough for a whole
session of trades), at most once per wallet per 12 h, only if it holds faucet mUSDC and has under 0.003 SOL. Caps:
20 grants per hour, and a daily cap from the budget: `GAS_SHARE` of the spare SOL, spread over the days until
`UNTIL`, divided by 0.05 (for example 10 spare SOL and 10 days left allow 10 grants a day). Every grant, a repeat
grant to the same wallet included, counts toward the caps. The gas station runs on its own 10 s timer, checks at
most 20 new addresses per poll with one RPC call, and saves its state after every grant.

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
- The program accepts any Pyth push price published within 60 s after expiry. The devnet feed updates about every
  32 s (measured), so that window holds about two prices and a settler could pick either; the keeper settles on the
  first. Pyth's off-chain Hermes and benchmarks APIs answer 401 without a key (checked 1 Dec), so posting a
  historical price for an exact second is not possible.
- If nobody settles within the 60 s window (keeper and every user offline, or an RPC outage), the oracle path is
  closed for good. From 15 min after expiry the market's creator can then settle it by hand: the keeper does this
  automatically for its markets, declaring the first Pyth push update published after expiry and that
  transaction's signature. **This late path trusts the creator**: the program cannot re-check the declared price; it
  only requires a publish time between expiry and expiry + 15 min, and refuses while the Pyth account still holds a
  valid price inside the 60 s window (then anyone must settle from the oracle). It is flagged "manual" in the market's record and
  shown as MANUAL in the app, which re-reads the linked Pyth transaction and shows "evidence matches" only if that
  transaction verified and wrote exactly the declared price, confidence and publish time.
- Only SOL/USD: the BTC and ETH push accounts on devnet were 4 and 14 days stale when checked.
- The gas station is a convenience for judges (devnet SOL is scarce); it is rate-limited and has no value at risk.

## Licence

MIT
