import { test } from "node:test";
import assert from "node:assert/strict";
import { normCdf, fairYesProb, seedBps, realizedVol, ladderStrikes, hedgePlan, pace, SECONDS_PER_YEAR } from "./pricing.ts";

const near = (a: number, b: number, eps: number) => assert.ok(Math.abs(a - b) <= eps, `${a} vs ${b}`);

test("normal CDF matches known quantiles", () => {
  near(normCdf(0), 0.5, 1e-7);
  near(normCdf(1.959964), 0.975, 1e-6);
  near(normCdf(-1), 1 - normCdf(1), 1e-9);
});

test("fair price: at the money is just under 50%, falls as the strike rises, collapses at expiry", () => {
  const atm = fairYesProb(73.4, 73.4, 0.65, 3600);
  assert.ok(atm < 0.5 && atm > 0.497, String(atm));
  assert.ok(fairYesProb(73.4, 74, 0.65, 3600) < atm);
  assert.ok(fairYesProb(73.4, 72.8, 0.65, 3600) > atm);
  assert.equal(fairYesProb(73.4, 73, 0.65, 0), 1);
  assert.equal(fairYesProb(73.4, 74, 0.65, 0), 0);
});

test("seed price is clamped to the pm-AMM range 1%..99%", () => {
  assert.equal(seedBps(0.5), 5000);
  assert.equal(seedBps(0.0001), 100);
  assert.equal(seedBps(0.99999), 9900);
});

test("realised vol recovers a known volatility and falls back with few samples", () => {
  const r = 0.001, dt = 32;
  const s = Array.from({ length: 200 }, (_, i) => ({ t: i * dt, p: 73 * Math.exp((i % 2 ? -1 : 1) * r * (i % 2)) }));
  // alternating up/down moves of size r every dt seconds
  const alt = Array.from({ length: 200 }, (_, i) => ({ t: i * dt, p: i % 2 ? 73 * Math.exp(r) : 73 }));
  near(realizedVol(alt), r * Math.sqrt(SECONDS_PER_YEAR / dt), 1e-9);
  assert.equal(realizedVol(s.slice(0, 5)), 0.65);
  assert.equal(realizedVol(alt.map((x) => ({ ...x, p: 73 }))), 0.3); // flat price -> floor
});

test("ladder brackets spot and rounds to 10 cents", () => {
  assert.deepEqual(ladderStrikes(73.39, 0.65, 7200), [72.8, 73.4, 74]);
  assert.deepEqual(ladderStrikes(73.39, 0.65, 7200, [0, 0]), [73.4]);
});

test("hedge plan is sized with the pool's quote, fee and price impact included", () => {
  // flat price 0.20 with the 2% fee: 1 mUSDC buys 4.9 shares, so net per mUSDC = 3.9
  const flat = (usdc: number) => (usdc * 0.98) / 0.2;
  const h = hedgePlan({ side: "long", sizeSol: 10, entry: 75, strike: 72, quote: flat })!;
  assert.equal(h.buy, "NO");
  near(h.lossAtStrike, 30, 1e-9);
  near(h.cost, 30 / 3.9, 1e-6); // the fee-free arithmetic (7.5) would leave the loss uncovered
  near(h.payoutIfHit - h.cost, 30, 1e-6); // payout minus premium covers the loss
  assert.equal(h.tooThin, false);
  // price impact: the average price rises with size, so it costs more than the flat quote
  const impact = (usdc: number) => 20 * (1 - Math.exp(-usdc / 20)) * 4.9;
  const hi = hedgePlan({ side: "long", sizeSol: 10, entry: 75, strike: 72, quote: impact })!;
  assert.ok(hi.cost > h.cost && hi.payoutIfHit - hi.cost >= 30 - 1e-6);
  // a pool that can never pay out enough
  assert.equal(hedgePlan({ side: "long", sizeSol: 10, entry: 75, strike: 72, quote: (u) => Math.min(u / 0.2, 20) })!.tooThin, true);
  // sized for the worst fill the swap accepts (1.5% slippage): that fill must still cover the loss
  const worst = hedgePlan({ side: "long", sizeSol: 10, entry: 75, strike: 72, quote: flat, slippageBps: 150 })!;
  near(worst.payoutIfHit, flat(worst.cost) * 0.985, 1e-9);
  near(worst.payoutIfHit - worst.cost, 30, 1e-6);
  assert.ok(worst.cost > h.cost);
  assert.equal(hedgePlan({ side: "short", sizeSol: 1, entry: 75, strike: 72, quote: flat }), null);
  assert.equal(hedgePlan({ side: "short", sizeSol: 2, entry: 70, strike: 72, quote: flat })!.buy, "YES");
});

test("pacing spends the spare SOL evenly until the end date", () => {
  // 336 hourly expiries left, 0.045 SOL per market
  assert.deepEqual(pace(50, 0.045, 336, 3), { strikes: 3, stride: 1 }); // 45.4 SOL needed for the full ladder
  assert.deepEqual(pace(20, 0.045, 336, 3), { strikes: 1, stride: 1 }); // 15.1 SOL needed for one strike an hour
  assert.deepEqual(pace(7.5, 0.045, 336, 3), { strikes: 1, stride: 3 }); // one strike every 3rd hour: 112 markets, 5.0 SOL
  assert.deepEqual(pace(0.3, 0.045, 10, 3), { strikes: 1, stride: 2 });
  assert.equal(pace(0, 0.045, 10, 3).stride, Infinity); // nothing to spend
  assert.deepEqual(pace(1, 0.045, -5, 3), { strikes: 3, stride: 1 }); // past the end date: at least one expiry
});
