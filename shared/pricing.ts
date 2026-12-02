// Fair-price math for "SOL above K at T" markets and the hedge calculator.
// Model: zero-drift lognormal price (Black-Scholes digital with r = 0): P(S_T > K) = N(d2),
// d2 = (ln(S/K) - sigma^2 tau / 2) / (sigma sqrt(tau)), tau in years.

export const SECONDS_PER_YEAR = 365 * 86_400;

/** Standard normal CDF (Abramowitz & Stegun 7.1.26 erf, |error| < 1.5e-7). */
export function normCdf(x: number): number {
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const erf = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return x >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

export function fairYesProb(spot: number, strike: number, sigmaAnnual: number, tauSecs: number): number {
  if (tauSecs <= 0 || sigmaAnnual <= 0) return spot > strike ? 1 : 0;
  const sd = sigmaAnnual * Math.sqrt(tauSecs / SECONDS_PER_YEAR);
  return normCdf((Math.log(spot / strike) - (sd * sd) / 2) / sd);
}

/** pm-AMM accepts initial prices of 1%..99% (100..9900 bps). */
export const seedBps = (prob: number) => Math.min(9900, Math.max(100, Math.round(prob * 10_000)));

export type Sample = { t: number; p: number }; // unix seconds, USD

/**
 * Annualised realised volatility from irregular samples: sum of squared log returns / elapsed time.
 * Falls back to `fallback` with fewer than `minObs` returns; clamped to [floor, cap].
 */
export function realizedVol(samples: Sample[], o = { minObs: 20, floor: 0.3, cap: 2, fallback: 0.65 }): number {
  const s = [...samples].sort((a, b) => a.t - b.t).filter((x, i, a) => i === 0 || x.t > a[i - 1].t);
  if (s.length - 1 < o.minObs) return o.fallback;
  let sq = 0;
  for (let i = 1; i < s.length; i++) sq += Math.log(s[i].p / s[i - 1].p) ** 2;
  const elapsed = s[s.length - 1].t - s[0].t;
  const vol = Math.sqrt((sq / elapsed) * SECONDS_PER_YEAR);
  return Math.min(o.cap, Math.max(o.floor, vol));
}

/**
 * Strike ladder around spot: K = spot * exp(k * sd) for each offset k (in standard deviations to expiry),
 * rounded to `stepUsd`, de-duplicated, ascending.
 */
export function ladderStrikes(spot: number, sigmaAnnual: number, tauSecs: number, offsets = [-0.8, 0, 0.8], stepUsd = 0.1): number[] {
  const sd = sigmaAnnual * Math.sqrt(tauSecs / SECONDS_PER_YEAR);
  const ks = offsets.map((k) => Math.round((spot * Math.exp(k * sd)) / stepUsd) * stepUsd);
  return [...new Set(ks.map((k) => Number(k.toFixed(2))))].sort((a, b) => a - b);
}

/**
 * "Hedge my perp": a binary share pays 1 mUSDC if the price ends on the losing side of `strike`.
 * Long perp -> buy NO on "SOL above K" (pays if S_T <= K); short perp -> buy YES (pays if S_T > K).
 * `quote(usdc)` is the number of shares the pool gives for that much mUSDC (the pm-AMM quote: fee and price impact
 * included). The plan is the smallest spend whose payout minus that spend covers the perp loss at the strike, counting
 * only the worst fill the swap accepts (`slippageBps` below the quote), so any fill that executes covers it.
 * tooThin: the pool cannot pay that much net at any size (payout minus spend is checked up to 100,000 mUSDC).
 */
export function hedgePlan(p: { side: "long" | "short"; sizeSol: number; entry: number; strike: number; quote: (usdc: number) => number; slippageBps?: number }) {
  const lossAtStrike = p.side === "long" ? (p.entry - p.strike) * p.sizeSol : (p.strike - p.entry) * p.sizeSol;
  if (!(lossAtStrike > 0)) return null;
  const buy: "NO" | "YES" = p.side === "long" ? "NO" : "YES";
  const fill = (usdc: number) => (p.quote(usdc) * (10_000 - (p.slippageBps ?? 0))) / 10_000;
  const covers = (usdc: number) => fill(usdc) - usdc >= lossAtStrike;
  // payout minus spend rises, peaks and falls as the price nears 1: scan up in 25% steps to the first spend that covers
  let hi = lossAtStrike / 100;
  while (!covers(hi)) if ((hi *= 1.25) > 100_000) return { buy, lossAtStrike, tokens: 0, cost: 0, payoutIfHit: 0, tooThin: true };
  let lo = hi / 1.25;
  for (let i = 0; i < 50; i++) {
    const mid = (lo + hi) / 2;
    if (covers(mid)) hi = mid;
    else lo = mid;
  }
  const tokens = fill(hi); // at least this many shares, or the swap fails
  return { buy, lossAtStrike, tokens, cost: hi, payoutIfHit: tokens, tooThin: false };
}

/**
 * Budget pacing for the keeper: spread the spare devnet SOL evenly over the expiries left until the end date.
 * per = spare / (cost per market * expiries left). per >= full: the full ladder; per >= 1: the at-the-money strike
 * only; per < 1: one strike on every `stride`-th expiry only.
 */
export function pace(spareSol: number, costSol: number, expiriesLeft: number, full: number): { strikes: number; stride: number } {
  const per = Math.max(0, spareSol) / (costSol * Math.max(1, expiriesLeft));
  if (per >= full) return { strikes: full, stride: 1 };
  if (per >= 1) return { strikes: 1, stride: 1 };
  return { strikes: 1, stride: per > 0 ? Math.ceil(1 / per) : Infinity };
}
