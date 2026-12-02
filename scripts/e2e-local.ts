// End-to-end test on a local validator with the REAL pm-AMM program cloned from devnet:
// create Strike markets (one at a pre-funded record address) -> trade -> every account check and timing rule
// rejected with its error code -> resolve from the Pyth account -> double resolve rejected -> winner claims -> keeper
// collects LP -> 15 min after its expiry, a market that missed the oracle window is settled manually by its creator.
// Run: node scripts/e2e-local.ts (starts and stops the validator; ~27 min). SKIP_MANUAL=1 skips the last step (~12 min).
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { ComputeBudgetProgram, Connection, Keypair, LAMPORTS_PER_SOL, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import type { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import bs58 from "bs58";
import { FALLBACK_DELAY_SECS, PM_AMM_ID, USDC_MINT, authorityPda, createMarketIx, fallbackIx, fetchRecords, marketIdFor, recordPda, resolveIx, strikeUnits, decodeRecord } from "../shared/strike.ts";
import { fairYesProb, seedBps } from "../shared/pricing.ts";

const require = createRequire(import.meta.url);
const { PmAmmClient } = require("@pm-amm/sdk");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");

const key = (n: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(join(homedir(), ".config/solana-perps-2026", n), "utf8"))));
const keeper = key("keeper.json");
const trader = key("trader1.json");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => Math.floor(Date.now() / 1000);

const SPOT = 73.4;
const END = Math.ceil((now() + 600) / 60) * 60; // >= 5 min after creation (the validator takes ~1 min), whole minute
const END_B = END - 120; // market B: the Pyth price (END + 7) is outside its 60 s window, so only manual settlement works
const PUBLISH = END + 7; // the first Pyth push after expiry
const validator = spawn("bash", [join(import.meta.dirname, "local-validator.sh"), String(PUBLISH), String(strikeUnits(SPOT))], { stdio: "ignore" });
process.on("exit", () => validator.kill());

const conn = new Connection("http://127.0.0.1:8899", "confirmed");
for (let i = 0; ; i++) {
  try {
    await conn.getLatestBlockhash();
    break;
  } catch {
    if (i > 90) throw new Error("validator did not start");
    await sleep(1000);
  }
}
console.log("validator up; expiry", new Date(END * 1000).toISOString());
for (const k of [keeper, trader]) await conn.confirmTransaction(await conn.requestAirdrop(k.publicKey, 10 * LAMPORTS_PER_SOL));

const clientFor = (kp: Keypair) => PmAmmClient.fromProvider(new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" }), PM_AMM_ID, USDC_MINT);
const kc = clientFor(keeper);
const tc = clientFor(trader);
const send = (ixs: TransactionInstruction[], signer = keeper, cu = 1_400_000) =>
  sendAndConfirmTransaction(conn, new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: cu }), ...ixs), [signer], { commitment: "confirmed" });
const usdc = async (owner: Keypair) => Number((await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(USDC_MINT, owner.publicKey))).value.amount) / 1e6;
// Strike error codes (program/src/lib.rs StrikeError): 2 BadAccount, 3 AlreadyResolved, 4 TooEarly, 5 Price, 6 OracleOpen
const fails = async (p: Promise<unknown>, what: string, code?: number) => {
  try {
    await p;
  } catch (e) {
    const msg = String((e as Error).message);
    const hit = msg.match(/custom program error: 0x[0-9a-f]+/)?.[0] ?? msg.split("\n")[0].slice(0, 90);
    if (code !== undefined) assert.ok(msg.includes(`custom program error: 0x${code.toString(16)}.`), `${what}: expected error ${code}, got ${hit}`);
    console.log(`  ok: ${what} rejected (${hit})`);
    return;
  }
  assert.fail(`${what} should have failed`);
};

const authority = authorityPda();
const feeAta = getAssociatedTokenAddressSync(USDC_MINT, authority, true);
await send([createAssociatedTokenAccountIdempotentInstruction(keeper.publicKey, feeAta, authority, USDC_MINT)]);

// 1) create: one strike below spot (YES should win) and one above (NO should win), plus market B at an earlier expiry
const markets = [];
for (const [k, end] of [[SPOT - 0.5, END], [SPOT + 0.5, END], [SPOT, END_B]]) {
  const strike = strikeUnits(k);
  const bps = seedBps(fairYesProb(SPOT, k, 0.65, end - now()));
  const { ix, market } = createMarketIx({ creator: keeper.publicKey, marketId: marketIdFor(end, strike), endTs: end, strike, seedBps: bps });
  if (markets.length === 0) {
    // griefing attempt: send lamports to the record address first (it is predictable); creation must still work
    await send([SystemProgram.transfer({ fromPubkey: trader.publicKey, toPubkey: recordPda(market), lamports: 1_000_000 })], trader);
    console.log("  pre-funded the record address", recordPda(market).toBase58().slice(0, 6), "with 0.001 SOL");
  }
  const solBefore = await conn.getBalance(keeper.publicKey);
  const sig = await send([
    SystemProgram.transfer({ fromPubkey: keeper.publicKey, toPubkey: authority, lamports: 0.05 * LAMPORTS_PER_SOL }),
    ix,
    await kc.ix.depositLiquidity({ signer: keeper.publicKey, market, amount: 100_000_000 }),
  ]);
  const left = await conn.getBalance(authority);
  console.log(`created K=$${k.toFixed(2)} seed=${bps}bps market=${market.toBase58()} keeper SOL spent=${(solBefore - (await conn.getBalance(keeper.publicKey))) / 1e9} authority left=${left / 1e9} sig=${sig.slice(0, 16)}…`);
  const m = await kc.fetchMarket(market);
  assert.ok(m.authority.equals(authority), "market authority is the Strike PDA");
  assert.equal(m.initialPriceBps, bps);
  console.log(`  pm-AMM name: "${Buffer.from(m.name).toString().replace(/\0+$/, "")}"`);
  markets.push({ k, market });
}
const marketB = markets.pop()!.market;
const rec0 = decodeRecord(recordPda(markets[0].market), (await conn.getAccountInfo(recordPda(markets[0].market)))!.data)!;
assert.equal(rec0.endTs, END, "record written at the pre-funded address");
// pm-AMM rent actually used per market = 0.05 SOL - what the PDA kept
console.log("records:", (await fetchRecords(conn)).map((r) => `${r.market.toBase58().slice(0, 6)} status=${r.status}`).join(", "));

// 2) trade: trader buys 10 mUSDC of YES on both markets
const before = await usdc(trader);
for (const { market } of markets) await tc.send.swap(market, "usdcToYes", 10_000_000, 1);
console.log(`trader bought YES on both: mUSDC ${before} -> ${await usdc(trader)}; creator fees so far ${(await conn.getTokenAccountBalance(feeAta)).value.uiAmount}`);

// 3) every check rejects with its own error code
const [A, A2] = markets.map((m) => m.market);
const evidence = { price: strikeUnits(SPOT + 1), conf: 1_000_000n, publishTime: END_B + 10, sig: bs58.encode(Buffer.alloc(64, 7)) };
await fails(send([resolveIx(trader.publicKey, A)], trader), "early resolve (pm-AMM MarketNotExpired)");
await fails(send([resolveIx(trader.publicKey, marketB)], trader), "resolve with a price published 127 s after expiry (window 60 s)", 5);
const tampered = (k: number, pubkey: PublicKey) => {
  const i = resolveIx(trader.publicKey, A);
  i.keys[k] = { ...i.keys[k], pubkey };
  return i;
};
await fails(send([tampered(1, getAssociatedTokenAddressSync(USDC_MINT, trader.publicKey))], trader), "resolve with a record not owned by Strike", 2);
await fails(send([tampered(1, recordPda(A2))], trader), "resolve with another market's record", 2);
await fails(send([tampered(2, keeper.publicKey)], trader), "resolve with a wrong authority", 2);
await fails(send([fallbackIx(trader.publicKey, marketB, evidence)], trader), "manual settlement by a non-creator", 2);
await fails(send([fallbackIx(keeper.publicKey, marketB, evidence)]), "manual settlement before expiry + 15 min", 4);

// 4) wait for expiry, then anyone (here: the trader) resolves both with the Pyth account
while (now() < END + 3) await sleep(2000);
const forged = resolveIx(trader.publicKey, markets[0].market);
forged.keys[4] = { pubkey: getAssociatedTokenAddressSync(USDC_MINT, trader.publicKey), isSigner: false, isWritable: false };
await fails(send([forged], trader), "resolve with a non-Pyth price account", 2);
await fails(send([fallbackIx(keeper.publicKey, A, evidence)]), "manual settlement while a valid Pyth price is in the window", 6);
let resolved = false;
for (let i = 0; i < 15 && !resolved; i++) {
  try {
    const sig = await send(markets.map((m) => resolveIx(trader.publicKey, m.market)), trader);
    console.log("resolved both by a non-creator, sig", sig.slice(0, 16) + "…");
    resolved = true;
  } catch (e) {
    console.log("  resolve not yet accepted:", String((e as Error).message).split("\n")[0].slice(0, 80));
    await sleep(2000);
  }
}
assert.ok(resolved);
for (const { k, market } of markets) {
  const r = decodeRecord(recordPda(market), (await conn.getAccountInfo(recordPda(market)))!.data)!;
  const m = await kc.fetchMarket(market);
  console.log(`K=$${k.toFixed(2)}: record outcome=${r.outcome} pm-AMM winningSide=${m.winningSide} price=${Number(r.settlePrice) / 1e8} publish=${r.settlePublishTime} resolver=${r.resolver.toBase58().slice(0, 6)}`);
  assert.equal(r.outcome, k < SPOT ? 1 : 2);
  assert.equal(m.winningSide, r.outcome);
  assert.equal(r.settlePublishTime, PUBLISH);
  assert.ok(r.resolver.equals(trader.publicKey));
}

// 5) a second resolve, and manual settlement after the oracle settled, are rejected
await fails(send([resolveIx(keeper.publicKey, A)]), "double resolve", 3);
await fails(send([fallbackIx(keeper.publicKey, A, evidence)]), "manual settlement after an oracle settlement", 3);

// 6) the winner claims, the keeper collects its LP position
const t0 = await usdc(trader);
await tc.send.claimWinnings(markets[0].market);
console.log(`trader claimed: mUSDC ${t0} -> ${await usdc(trader)}`);
const k0 = await usdc(keeper);
for (const { market } of markets) {
  await kc.send.claimLpResiduals(market);
  await kc.send.claimWinnings(market);
}
const k1 = await usdc(keeper);
console.log(`keeper collected its liquidity: mUSDC ${k0} -> ${k1} (deposited 200)`);
assert.ok(k1 > k0, "keeper got USDC back from its LP positions");

// 7) market B missed its oracle window; from END_B + 15 min its creator settles it from a declared Pyth update
if (process.env.SKIP_MANUAL !== "1") {
  console.log(`waiting until ${new Date((END_B + FALLBACK_DELAY_SECS + 3) * 1000).toISOString()} for manual settlement of market B…`);
  while (now() < END_B + FALLBACK_DELAY_SECS + 3) await sleep(5000);
  const sig = await send([fallbackIx(keeper.publicKey, marketB, evidence)]);
  const r = decodeRecord(recordPda(marketB), (await conn.getAccountInfo(recordPda(marketB)))!.data)!;
  const m = await kc.fetchMarket(marketB);
  console.log(`manual settlement of B, sig ${sig.slice(0, 16)}…: status=${r.status} outcome=${r.outcome} winningSide=${m.winningSide} price=${Number(r.settlePrice) / 1e8} publish=+${r.settlePublishTime - END_B}s pushSig=${r.settleSig?.slice(0, 8)}…`);
  assert.equal(r.status, 2, "flagged manual");
  assert.equal(r.outcome, 1, "declared price above the strike: YES");
  assert.equal(m.winningSide, 1);
  assert.equal(r.settleSig, evidence.sig);
  assert.equal(r.settlePublishTime, END_B + 10);
  await fails(send([fallbackIx(keeper.publicKey, marketB, evidence)]), "second manual settlement", 3);
}
console.log("E2E OK");
process.exit(0);
