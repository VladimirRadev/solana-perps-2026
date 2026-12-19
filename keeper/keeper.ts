// Strike keeper: one process that (1) opens a ladder of "SOL above $K" markets for each upcoming hourly expiry,
// seeded at the model fair price and funded with liquidity, (2) resolves every expired market through the Strike
// program as soon as the first Pyth price after expiry is on chain, (3) collects its LP residuals and winnings.
// Resolution is permissionless: if this process dies, anyone (the web app has a button) can resolve instead.
//
// Run: npm run keeper            (env: see CONFIG below)
import { createRequire } from "node:module";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import type { TransactionInstruction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  FALLBACK_DELAY_SECS,
  GAS_TOPIC,
  PM_AMM_ID,
  WINDOW_SECS,
  SOL_USD_PUSH,
  USDC_MINT,
  authorityPda,
  closeOutcomeIxs,
  createMarketIx,
  decodePyth,
  fallbackIx,
  fetchRecords,
  findPushUpdate,
  randomMarketId,
  resolveIx,
  strikeLabel,
  strikeUnits,
  timeLabel,
  usd,
} from "../shared/strike.ts";
import type { StrikeRecord } from "../shared/strike.ts";
import { fairYesProb, ladderStrikes, pace, realizedVol, seedBps } from "../shared/pricing.ts";
import { collectedFromEvents, dueForManual, dueToResolve, fastPoll, gasAllowed, gasBatch, gasDailyCap, manualAccepts, missingStrikes, nextManual, readState, writeState } from "./logic.ts";
import type { Grant } from "./logic.ts";
import type { Sample } from "../shared/pricing.ts";

const require = createRequire(import.meta.url);
const { PmAmmClient } = require("@pm-amm/sdk"); // CJS build: the ESM build breaks on BN under raw Node
const { AnchorProvider, Wallet } = require("@anchor-lang/core");

const env = (k: string, d: string) => process.env[k] ?? d;
const CONFIG = {
  rpc: env("RPC_URL", "https://api.devnet.solana.com"),
  historyRpc: env("PYTH_HISTORY_RPC", env("RPC_URL", "https://api.devnet.solana.com")), // where Pyth push history is read
  keypair: env("KEEPER_KEYPAIR", join(homedir(), ".config/solana-perps-2026/keeper.json")),
  cadenceSecs: Number(env("CADENCE_SECS", "3600")), // one expiry every hour, on the hour (UTC)
  horizon: Number(env("HORIZON", "2")), // keep markets open for the next N expiries (each market lives N hours)
  offsets: env("LADDER", "-0.8,0,0.8").split(",").map(Number), // strikes at spot * exp(k * sd)
  stepUsd: Number(env("STEP_USD", "0.1")),
  liquidityUsdc: Number(env("LIQUIDITY_USDC", "40")), // mUSDC per market; the faucet is off, so 24 h of markets must fit the balance
  pmRentLamports: Number(env("PM_RENT_LAMPORTS", String(0.05 * LAMPORTS_PER_SOL))), // rent the PDA pays per market
  minSolForCreate: Number(env("MIN_SOL", "0.1")),
  // budget pacing: spread the SOL above MIN_SOL over the expiries left until UNTIL (end of judging, 15 Dec 23:00 Sofia)
  costSol: Number(env("COST_SOL", "0.03")), // measured on devnet 2 Dec: 0.0288 SOL per market, all costs included
  untilTs: Date.parse(env("UNTIL", "2026-12-15T21:00:00Z")) / 1000,
  tickMs: Number(env("TICK_MS", "5000")),
  create: env("CREATE", "1") === "1",
  gas: env("GAS", "1") === "1", // fund judges' burner wallets with fee SOL (requests arrive on ntfy.sh/GAS_TOPIC)
  gasLamports: Number(env("GAS_LAMPORTS", String(0.05 * LAMPORTS_PER_SOL))), // a judge's whole session of fees
  gasPerHour: Number(env("GAS_PER_HOUR", "20")),
  gasShare: Number(env("GAS_SHARE", "0.5")), // share of the spare SOL budget for gas; sets the daily grant cap
  stateDir: env("STATE_DIR", join(dirname(fileURLToPath(import.meta.url)), "state")),
};
const MIN_LEAD_SECS = 420; // never open a market with less than 7 minutes to run (pm-AMM minimum is 5)

const conn = new Connection(CONFIG.rpc, "confirmed");
const keeper = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(CONFIG.keypair, "utf8"))));
const client = PmAmmClient.fromProvider(new AnchorProvider(conn, new Wallet(keeper), { commitment: "confirmed" }), PM_AMM_ID, USDC_MINT);
const authority = authorityPda();

mkdirSync(CONFIG.stateDir, { recursive: true });
const samplesFile = join(CONFIG.stateDir, "samples.json");
const eventsFile = join(CONFIG.stateDir, "events.jsonl");
const doneFile = join(CONFIG.stateDir, "collected.json");
const gasFile = join(CONFIG.stateDir, "gas.json");
const unsettleableFile = join(CONFIG.stateDir, "unsettleable.json");
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(0, 19) + "Z", ...a);
let samples: Sample[] = readState(samplesFile, () => [], log);
// done list; if it is lost, the event log rebuilds it (a market missing from both is only re-checked, see collect)
const collected = new Set<string>(readState(doneFile, () => collectedFromEvents(eventsFile), log));
// gas station state: last ntfy message id read, and an append-only log of grants (wallet, unix seconds)
const gasState: { since: string; grants: Grant[] } = { since: "10m", grants: [], ...readState(gasFile, () => ({}), log) };
const saveGas = () => writeState(gasFile, gasState);

const event = (e: Record<string, unknown>) => appendFileSync(eventsFile, JSON.stringify({ at: new Date().toISOString(), ...e }) + "\n");

/** One-line error: the message, plus the program log line that says why (a failed simulation's message alone does not). */
const why = (e: unknown) => {
  const logs: string[] = (e as { logs?: string[] }).logs ?? [];
  const hit = [...logs].reverse().find((l) => /insufficient|already in use|Error|failed:/.test(l));
  return String((e as Error).message).split("\n")[0] + (hit ? ` [${hit}]` : "");
};

async function send(ixs: TransactionInstruction[], cu = 1_400_000): Promise<string> {
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: cu }), ...ixs);
  return sendAndConfirmTransaction(conn, tx, [keeper], { commitment: "confirmed" });
}

function recordSample(publishTime: number, price: number) {
  if (samples.length && samples[samples.length - 1].t >= publishTime) return;
  samples.push({ t: publishTime, p: price });
  const cutoff = publishTime - 6 * 3600; // realised vol over the last 6 hours
  samples = samples.filter((s) => s.t >= cutoff);
  writeState(samplesFile, samples);
}

const warned = new Set<string>();

/**
 * Settle our expired markets on the first Pyth price published at or after expiry. Runs every 2 s, single flight, and
 * reads the price account only from 5 s before one of our expiries until its 60 s window closes. A failed send
 * (expired blockhash, chain clock a second behind) is simply retried on the next poll.
 */
let resolving = false;
async function resolveLoop() {
  const now = Math.floor(Date.now() / 1000);
  if (resolving || !fastPoll(records, keeper.publicKey, now)) return;
  resolving = true;
  try {
    const acc = await conn.getAccountInfo(SOL_USD_PUSH);
    if (!acc) throw new Error("Pyth SOL/USD push account missing");
    const due = dueToResolve(records, keeper.publicKey, now, decodePyth(Buffer.from(acc.data)).publishTime);
    for (let i = 0; i < due.length; i += 3) {
      const batch = due.slice(i, i + 3);
      try {
        const sig = await send(batch.map((r) => resolveIx(keeper.publicKey, r.market)), 200_000 * batch.length);
        for (const r of batch) {
          r.status = 1; // until the next records refresh
          log(`resolved ${strikeLabel(r.strike)} @ ${timeLabel(r.endTs)} market=${r.market.toBase58()} sig=${sig}`);
          event({ kind: "resolve", market: r.market.toBase58(), strike: r.strike.toString(), endTs: r.endTs, sig });
        }
      } catch (e) {
        log(`resolve failed (${batch.length} markets, retry in 2 s):`, why(e));
      }
      lastRecordsAt = 0;
    }
  } catch (e) {
    log("resolve loop error:", why(e));
  } finally {
    resolving = false;
  }
}

function warnMissed(now: number) {
  for (const r of records.filter((r) => r.status === 0 && r.creator.equals(keeper.publicKey) && now > r.endTs + WINDOW_SECS && !warned.has(r.market.toBase58()))) {
    warned.add(r.market.toBase58());
    log(`WARNING market ${r.market.toBase58()} missed the ${WINDOW_SECS} s oracle window; manual settlement from 15 min after expiry`);
  }
}

/**
 * shortcut: if the feed froze right after an in-window price, the program refuses manual settlement (OracleOpen, 0x6)
 * and the keeper only logs it every 5 min; the app's Settle button (oracle path) settles such a market.
 * Manual settlement of our markets that missed the 60 s oracle window (keeper or RPC down): from 15 min after expiry
 * the creator declares the first Pyth push update published at or after expiry, with that transaction's signature.
 * The program cannot re-check it, so it is trusted and flagged "manual" on chain and in the app.
 */
const history = new Connection(CONFIG.historyRpc, "confirmed");
let manualBusy = false;
const manualTried = new Map<number, number>(); // expiry -> last attempt (unix s)
// expiries with no Pyth update in the 15 min after: the program refuses them forever; kept so a restart skips them
const unsettleable = new Set<number>(readState(unsettleableFile, () => [], log));
async function manualDue(now: number) {
  const endTs = manualBusy ? undefined : nextManual(records, keeper.publicKey, now, manualTried, unsettleable);
  if (endTs === undefined) return;
  manualBusy = true;
  manualTried.set(endTs, now);
  try {
    const u = await findPushUpdate(history, endTs);
    if (!u) {
      log(`manual settlement ${timeLabel(endTs)}: no Pyth push update found yet, retry in 5 min`);
      return;
    }
    if (!manualAccepts(u.publishTime, endTs)) {
      unsettleable.add(endTs);
      writeState(unsettleableFile, [...unsettleable]);
      log(`manual settlement ${timeLabel(endTs)} impossible: the first Pyth push after expiry was published +${u.publishTime - endTs} s (limit ${FALLBACK_DELAY_SECS} s); not retried`);
      return;
    }
    const batch = dueForManual(records, keeper.publicKey, now).filter((r) => r.endTs === endTs);
    for (let i = 0; i < batch.length; i += 3) {
      const part = batch.slice(i, i + 3);
      const sig = await send(part.map((r) => fallbackIx(keeper.publicKey, r.market, u)), 100_000 * part.length);
      for (const r of part) {
        r.status = 2;
        log(`settled MANUALLY ${strikeLabel(r.strike)} @ ${timeLabel(endTs)} from Pyth push ${u.sig} (published +${u.publishTime - endTs} s) sig=${sig}`);
        event({ kind: "manual", market: r.market.toBase58(), strike: r.strike.toString(), endTs, price: String(u.price), publishTime: u.publishTime, pushSig: u.sig, sig });
      }
    }
  } catch (e) {
    log(`manual settlement ${timeLabel(endTs)} error (retry in 5 min):`, why(e));
  } finally {
    manualBusy = false;
    lastRecordsAt = 0;
  }
}

/** Open the strike ladder for each upcoming expiry that has no markets yet. */
let lastPlan = "";
async function createDue(records: StrikeRecord[], spot: number, now: number) {
  const sigma = realizedVol(samples);
  const spare = (await conn.getBalance(keeper.publicKey)) / LAMPORTS_PER_SOL - CONFIG.minSolForCreate;
  const plan = pace(spare, CONFIG.costSol, Math.ceil((CONFIG.untilTs - now) / CONFIG.cadenceSecs), CONFIG.offsets.length);
  const nth = (n: number) => n + (n % 10 === 1 && n % 100 !== 11 ? "st" : n % 10 === 2 && n % 100 !== 12 ? "nd" : n % 10 === 3 && n % 100 !== 13 ? "rd" : "th");
  const planText = `${plan.strikes} strike(s) on every ${plan.stride === 1 ? "" : nth(plan.stride) + " "}expiry`;
  if (planText !== lastPlan) log(`budget: ${spare.toFixed(3)} spare SOL -> ${(lastPlan = planText)}`);
  const horizon = Math.max(CONFIG.horizon, Math.min(plan.stride, 24)); // keep one market open between paced expiries
  const first = Math.ceil((now + MIN_LEAD_SECS) / CONFIG.cadenceSecs) * CONFIG.cadenceSecs;
  for (let endTs = first; endTs <= now + horizon * CONFIG.cadenceSecs; endTs += CONFIG.cadenceSecs) {
    if (Math.round(endTs / CONFIG.cadenceSecs) % plan.stride !== 0) continue;
    const tau = endTs - now;
    const ladder = ladderStrikes(spot, sigma, tau, plan.strikes === CONFIG.offsets.length ? CONFIG.offsets : [0], CONFIG.stepUsd).map(strikeUnits);
    for (const strike of missingStrikes(records, keeper.publicKey, endTs, ladder)) {
      const sol = (await conn.getBalance(keeper.publicKey)) / LAMPORTS_PER_SOL;
      if (sol < CONFIG.minSolForCreate) {
        log(`not creating: keeper has ${sol.toFixed(3)} SOL (< ${CONFIG.minSolForCreate}); fund ${keeper.publicKey.toBase58()}`);
        return;
      }
      // random id; restart safety comes from missingStrikes (own records). A send that throws has not landed:
      // sendAndConfirmTransaction waits until the blockhash expires, and records are re-read before the retry.
      const marketId = randomMarketId();
      const bps = seedBps(fairYesProb(spot, usd(strike), sigma, tau));
      const { ix, market } = createMarketIx({ creator: keeper.publicKey, marketId, endTs, strike, seedBps: bps });
      const topUp = CONFIG.pmRentLamports - (await conn.getBalance(authority));
      const ixs = [
        ...(topUp > 0 ? [SystemProgram.transfer({ fromPubkey: keeper.publicKey, toPubkey: authority, lamports: topUp })] : []),
        ix,
        await client.ix.depositLiquidity({ signer: keeper.publicKey, market, amount: CONFIG.liquidityUsdc * 1e6 }),
      ];
      try {
        const sig = await send(ixs, 1_400_000);
        log(`created ${strikeLabel(strike)} @ ${timeLabel(endTs)} seed=${(bps / 100).toFixed(2)}% sigma=${(sigma * 100).toFixed(0)}% spot=$${spot.toFixed(3)} market=${market.toBase58()} sig=${sig}`);
        event({ kind: "create", market: market.toBase58(), marketId: marketId.toString(), strike: strike.toString(), endTs, seedBps: bps, sigma, spot, sig });
        lastRecordsAt = 0; // re-read records next tick, so this expiry is not attempted again
      } catch (e) {
        log(`create failed ${strikeLabel(strike)} @ ${timeLabel(endTs)} (retried next tick):`, why(e));
        lastRecordsAt = 0; // it may have landed after all: re-read records before the retry
      }
    }
  }
}

/** After resolution, turn the keeper's LP position into USDC: residual tokens out, then winning tokens -> USDC.
 * send.* helpers (not ix.*) because they create the keeper's YES/NO token accounts, which it never held before. */
const collectTries = new Map<string, number>();
async function collect(records: StrikeRecord[]) {
  for (const r of records.filter((r) => r.status !== 0 && r.creator.equals(keeper.publicKey) && !collected.has(r.market.toBase58()))) {
    const key = r.market.toBase58();
    try {
      if (await client.fetchLpPosition(r.market, keeper.publicKey)) {
        // 0x177b NoResidualsToClaim: an earlier try claimed them and failed before claim_winnings, so go on to that
        const sig = await client.send.claimLpResiduals(r.market).catch((e: unknown) => (why(e).includes("0x177b") ? null : Promise.reject(e)));
        if (sig) event({ kind: "collect", step: "claim_lp_residuals", market: key, sig });
      }
      const sig = await client.send.claimWinnings(r.market);
      log(`collected LP from ${key} sig=${sig}`);
      event({ kind: "collect", step: "claim_winnings", market: key, sig });
      collected.add(key);
      await closeOutcomeAccounts(r).catch((e) => log(`close token accounts ${key} failed:`, why(e)));
    } catch (e) {
      const n = (collectTries.get(key) ?? 0) + 1;
      collectTries.set(key, n);
      log(`collect ${key} failed (try ${n}):`, why(e));
      if (n >= 3) collected.add(key); // give up after 3 tries; the position can still be claimed by hand
    }
    writeState(doneFile, [...collected]);
  }
}

/** The claims above opened the keeper's YES and NO token accounts: close them for their rent (losing side burned). */
async function closeOutcomeAccounts(r: StrikeRecord) {
  const ixs = await closeOutcomeIxs(conn, keeper.publicKey, r);
  if (ixs.length) event({ kind: "close", market: r.market.toBase58(), sig: await send(ixs, 60_000) });
}

/**
 * Gas station. The pm-AMM faucet gives burner wallets mUSDC but currently no SOL ("solSkipped":"reserve"), and a
 * wallet without SOL cannot pay fees. The web app posts the burner's address to a public ntfy.sh topic; this sends
 * it GAS_LAMPORTS of devnet SOL. Runs on its own 10 s timer, outside the market tick. Limits: once per wallet per
 * 12 h, only wallets that already hold the faucet's mUSDC and have < 0.003 SOL, at most GAS_PER_HOUR grants per hour
 * and a daily cap from the SOL budget (GAS_SHARE of the spare SOL spread over the days until UNTIL), never below
 * the SOL the keeper needs for markets. At most 20 addresses per poll, read with one RPC call; the state is saved
 * after every grant and the ntfy cursor moves only after that, so a crash cannot grant twice or skip a request.
 */
let gasBusy = false;
async function gasLoop() {
  if (!CONFIG.gas || gasBusy) return;
  gasBusy = true;
  try {
    const now = Math.floor(Date.now() / 1000);
    const res = await fetch(`https://ntfy.sh/${GAS_TOPIC}/json?poll=1&since=${gasState.since}`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return;
    const msgs = (await res.text()).split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((m) => m.event === "message");
    const { addrs, lastId } = gasBatch(msgs, 20);
    if (!lastId) return;
    const pks = addrs.map((a) => new PublicKey(a));
    const accs = await conn.getMultipleAccountsInfo([keeper.publicKey, ...pks, ...pks.map((pk) => getAssociatedTokenAddressSync(USDC_MINT, pk))]);
    let mine = accs[0]?.lamports ?? 0;
    const perDay = gasDailyCap(mine / LAMPORTS_PER_SOL - CONFIG.minSolForCreate, CONFIG.gasLamports / LAMPORTS_PER_SOL, (CONFIG.untilTs - now) / 86_400, CONFIG.gasShare);
    for (const [i, to] of addrs.entries()) {
      const sol = accs[1 + i]?.lamports ?? 0;
      const hasUsdc = Boolean(accs[1 + addrs.length + i]);
      if (sol >= 0.003 * LAMPORTS_PER_SOL || !hasUsdc || mine < (CONFIG.minSolForCreate + 0.2) * LAMPORTS_PER_SOL) continue;
      if (!gasAllowed(gasState.grants, to, now, CONFIG.gasPerHour, perDay)) {
        log(`gas refused for ${to}: caps (${CONFIG.gasPerHour}/h, ${perDay}/day from the budget) or funded < 12 h ago`);
        continue;
      }
      try {
        const sig = await send([SystemProgram.transfer({ fromPubkey: keeper.publicKey, toPubkey: pks[i], lamports: CONFIG.gasLamports })], 10_000);
        gasState.grants.push({ to, t: now });
        saveGas();
        mine -= CONFIG.gasLamports;
        log(`gas ${CONFIG.gasLamports / LAMPORTS_PER_SOL} SOL -> ${to} sig=${sig}`);
        event({ kind: "gas", to, sig });
      } catch (e) {
        log("gas failed:", why(e));
      }
    }
    gasState.since = lastId;
    saveGas();
  } catch (e) {
    log("gas station error:", why(e));
  } finally {
    gasBusy = false;
  }
}

/** Keep the keeper's mUSDC topped up from the pm-AMM faucet (1,000 per claim, 1 claim per wallet per hour); the faucet
 * also drips devnet SOL to low wallets when its reserve allows. */
let lastFaucet = 0;
async function faucetTopUp(now: number) {
  if (now - lastFaucet < 3700) return;
  const bal = await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(USDC_MINT, keeper.publicKey)).then((b) => b.value.uiAmount ?? 0).catch(() => 0);
  const sol = (await conn.getBalance(keeper.publicKey)) / LAMPORTS_PER_SOL;
  if (bal >= 10 * CONFIG.liquidityUsdc && sol >= 0.5) return;
  lastFaucet = now;
  const res = await fetch("https://pm-amm-devnet.vercel.app/api/faucet", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet: keeper.publicKey.toBase58() }),
    signal: AbortSignal.timeout(20_000),
  });
  log(`faucet top-up (had ${bal} mUSDC): ${res.status} ${(await res.text()).slice(0, 120)}`);
}

async function setup() {
  const fees = getAssociatedTokenAddressSync(USDC_MINT, authority, true);
  if (!(await conn.getAccountInfo(fees))) {
    // pm-AMM sends the market creator's half of the 2% fee to this account; swaps fail without it.
    const sig = await send([createAssociatedTokenAccountIdempotentInstruction(keeper.publicKey, fees, authority, USDC_MINT)]);
    log(`created creator-fee account ${fees.toBase58()} sig=${sig}`);
  }
  log(`keeper ${keeper.publicKey.toBase58()} authority ${authority.toBase58()} rpc ${CONFIG.rpc}`);
}

let records: StrikeRecord[] = [];
let lastRecordsAt = 0;
let busy = false;

async function tick() {
  if (busy) return;
  busy = true;
  try {
    const now = Math.floor(Date.now() / 1000);
    const acc = await conn.getAccountInfo(SOL_USD_PUSH);
    if (!acc) throw new Error("Pyth SOL/USD push account missing");
    const p = decodePyth(Buffer.from(acc.data));
    recordSample(p.publishTime, p.price);
    const anyDue = records.some((r) => r.status === 0 && r.endTs <= now && now <= r.endTs + WINDOW_SECS + 60);
    if (now - lastRecordsAt > 30 || anyDue) {
      records = await fetchRecords(conn, keeper.publicKey);
      lastRecordsAt = now;
    }
    warnMissed(now);
    void manualDue(now); // own single flight; can take ~30 s of RPC reads, so it does not hold up the tick
    if (CONFIG.create && now - p.publishTime < 120) await createDue(records, p.price, now); // only on a fresh price
    await collect(records);
    if (CONFIG.rpc.includes("devnet")) await faucetTopUp(now).catch((e) => log("faucet error:", (e as Error).message));
  } catch (e) {
    log("tick error:", why(e));
  } finally {
    busy = false;
  }
}

await setup().catch((e) => log("setup failed (fund the keeper with devnet SOL), continuing:", why(e)));
await tick();
setInterval(tick, CONFIG.tickMs);
setInterval(resolveLoop, 2000);
setInterval(gasLoop, 10_000);
