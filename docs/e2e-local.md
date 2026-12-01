# Local end-to-end test (1 Dec 2026)

`node scripts/e2e-local.ts` starts `solana-test-validator` with the **real devnet pm-AMM program**, Metaplex, the mUSDC mint and two funded token accounts cloned from devnet, loads the Strike program, and writes a synthetic Pyth SOL/USD account (price $73.40, published 7 s after expiry) at the real address. Output of the run at 19:50–19:58 Sofia time:

```
validator up; expiry 2026-12-01T17:57:00.000Z
created K=$72.90 seed=9900bps market=32hdnVmkx1EFB3YNNdHhUMk26MyQNKpLY5ZGfpiCV8Vt keeper SOL spent=0.054076608 authority left=0.01083216 sig=3tGhHspKtrd3aMi6…
  pm-AMM name: "SOL above $72.90 at 2026-12-01 17:57 UTC"
created K=$73.90 seed=100bps market=BSctyUoJowMrGfmtGJPJ7cQBrFiDW7f7ZKrRntJRvCoo keeper SOL spent=0.054076608 authority left=0.02166432 sig=5x33DS9CubzEU8Py…
  pm-AMM name: "SOL above $73.90 at 2026-12-01 17:57 UTC"
records: 32hdnV status=0, BSctyU status=0
trader bought YES on both: mUSDC 1000 -> 980; creator fees so far 0.2
  ok: early resolve rejected (Simulation failed. )
  ok: resolve with a non-Pyth price account rejected (Simulation failed. )
resolved both by a non-creator, sig 4akBzY5iUYLBZ94Q…
K=$72.90: record outcome=1 pm-AMM winningSide=1 price=73.4 publish=1796147827 resolver=6VWk8r
K=$73.90: record outcome=2 pm-AMM winningSide=2 price=73.4 publish=1796147827 resolver=6VWk8r
  ok: double resolve rejected (Simulation failed. )
trader claimed: mUSDC 980 -> 989.873292
keeper collected its liquidity: mUSDC 800 -> 1009.726706 (deposited 200)
E2E OK
```

What it proves: market creation by CPI from the Strike program (Strike → pm-AMM → Metaplex → System, depth 4) with the PDA as `market.authority` and the on-chain name; trading with the 1% creator fee; three rejected attacks (resolve before expiry, a non-Pyth account as the price, a second resolve); settlement by a wallet that is not the creator, with outcomes matching price vs strike on both sides; the winner's claim; and the liquidity provider's exit (`claim_lp_residuals` + `claim_winnings`).
