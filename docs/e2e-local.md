# Local end-to-end test (2 Dec 2026)

`node scripts/e2e-local.ts` starts `solana-test-validator` with the **real devnet pm-AMM program**, Metaplex, the mUSDC mint and two funded token accounts cloned from devnet, loads the Strike program, and writes a synthetic Pyth SOL/USD account (price $73.40, published 7 s after expiry) at the real address. Output of the run at 03:24–03:47 Sofia time on 2 Dec (random market ids, manual settlement bounded and refused while the oracle can settle):

```
validator up; expiry 2026-12-02T01:34:00.000Z
  pre-funded the record address Cu9wmo with 0.001 SOL
created K=$72.90 seed=9900bps market=4tzop6gCarHDuwg8sagZ5svLdk3xxrZqkQEMq6HUfLtP keeper SOL spent=0.053522048 authority left=0.01083216 sig=4dxNFFtQisJSWJMX…
  pm-AMM name: "SOL above $72.90 at 2026-12-02 01:34 UTC"
created K=$73.90 seed=100bps market=4nuU5Heb5mSBijqiKyVM3PEzMiUvn68cPdYFkYR54Qxg keeper SOL spent=0.054522048 authority left=0.02166432 sig=59GQh3bzVYAKroHS…
  pm-AMM name: "SOL above $73.90 at 2026-12-02 01:34 UTC"
created K=$73.40 seed=4995bps market=7VBMzqU5Y31A5xtaKNKXic5g2z4wrrJpjCmAAH1nRsav keeper SOL spent=0.054522048 authority left=0.03249648 sig=2t8jhhuneLqbiunY…
  pm-AMM name: "SOL above $73.40 at 2026-12-02 01:32 UTC"
records: 7VBMzq status=0, 4tzop6 status=0, 4nuU5H status=0
trader bought YES on both: mUSDC 1000 -> 980; creator fees so far 0.2
  ok: early resolve (pm-AMM MarketNotExpired) rejected (custom program error: 0x1773)
  ok: resolve with a price published 127 s after expiry (window 60 s) rejected (custom program error: 0x5)
  ok: resolve with a record not owned by Strike rejected (custom program error: 0x2)
  ok: resolve with another market's record rejected (custom program error: 0x2)
  ok: resolve with a wrong authority rejected (custom program error: 0x2)
  ok: manual settlement by a non-creator rejected (custom program error: 0x2)
  ok: manual settlement before expiry + 15 min rejected (custom program error: 0x4)
  ok: resolve with a non-Pyth price account rejected (custom program error: 0x2)
  ok: manual settlement while a valid Pyth price is in the window rejected (custom program error: 0x6)
resolved both by a non-creator, sig 57i921Nr3X2bm1Ya…
K=$72.90: record outcome=1 pm-AMM winningSide=1 price=73.4 publish=1796175247 resolver=6VWk8r
K=$73.90: record outcome=2 pm-AMM winningSide=2 price=73.4 publish=1796175247 resolver=6VWk8r
  ok: double resolve rejected (custom program error: 0x3)
  ok: manual settlement after an oracle settlement rejected (custom program error: 0x3)
trader claimed: mUSDC 980 -> 989.873297
keeper collected its liquidity: mUSDC 700 -> 909.726701 (deposited 200)
waiting until 2026-12-02T01:47:03.000Z for manual settlement of market B…
manual settlement of B, sig nqfFS39qvXvt3UFd…: status=2 outcome=1 winningSide=1 price=74.4 publish=+10s pushSig=99eUso3a…
  ok: second manual settlement rejected (custom program error: 0x3)
E2E OK
```

What it proves:

- **Creation** by CPI from the Strike program (Strike → pm-AMM → Metaplex → System, depth 4) with the PDA as `market.authority` and the on-chain name, also when someone sent lamports to the record's predictable address first.
- **Trading** with the 1% creator fee.
- **Every check rejects with its own error code** (Strike errors: 2 BadAccount, 3 AlreadyResolved, 4 TooEarly, 5 Price, 6 OracleOpen): resolve before expiry (pm-AMM 0x1773 MarketNotExpired), a price published 127 s after expiry (outside the 60 s window), a record not owned by Strike, another market's record, a wrong authority, a non-Pyth price account, manual settlement by a non-creator, manual settlement before expiry + 15 min, manual settlement while a valid Pyth price is in the window, a second resolve, manual settlement after an oracle settlement, and a second manual settlement.
- **Oracle settlement** by a wallet that is not the creator, with outcomes matching price vs strike on both sides.
- **Claims**: the winner's claim and the liquidity provider's exit (`claim_lp_residuals` + `claim_winnings`).
- **Manual settlement**: market B never had a price in its 60 s window; 15 minutes after its expiry its creator settled it from a declared Pyth update. The record carries status 2 ("manual"), the declared price, publish time and push-transaction signature, and pm-AMM's winning side matches.
