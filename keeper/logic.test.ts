import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import type { StrikeRecord } from "../shared/strike.ts";
import { collectedFromEvents, dueForManual, dueToResolve, fastPoll, gasAllowed, gasBatch, gasDailyCap, manualAccepts, missingStrikes, nextManual, readState, writeState } from "./logic.ts";

const me = Keypair.generate().publicKey;
const other = Keypair.generate().publicKey;
const rec = (endTs: number, creator = me, status = 0, strike = 1n) => ({ endTs, creator, status, strike }) as unknown as StrikeRecord;

test("resolve timing: poll fast from 5 s before an own expiry until its 60 s window closes", () => {
  const rs = [rec(1000)];
  assert.equal(fastPoll(rs, me, 994), false);
  assert.equal(fastPoll(rs, me, 995), true);
  assert.equal(fastPoll(rs, me, 1060), true);
  assert.equal(fastPoll(rs, me, 1061), false);
  assert.equal(fastPoll([rec(1000, other)], me, 1000), false); // others' markets are not ours to pay for
  assert.equal(fastPoll([rec(1000, me, 1)], me, 1000), false); // already settled
});

test("resolve timing: send the moment a price published at or after expiry is on chain", () => {
  const rs = [rec(1000), rec(1000, other), rec(1000, me, 1), rec(1060)];
  assert.deepEqual(dueToResolve(rs, me, 1003, 999), []); // last price is from before expiry
  assert.deepEqual(dueToResolve(rs, me, 1003, 1000).map((r) => r.endTs), [1000]);
  assert.deepEqual(dueToResolve(rs, me, 1070, 1061).map((r) => r.endTs), [1060]); // 1000 missed its window
});

test("manual settlement: only our own markets still open 15 min after expiry", () => {
  const rs = [rec(1000), rec(1000, other), rec(1000, me, 1), rec(2000)];
  assert.deepEqual(dueForManual(rs, me, 1899), []);
  assert.deepEqual(dueForManual(rs, me, 1900).map((r) => r.endTs), [1000]);
});

test("manual settlement: one expiry per pass, the newest due; a failing or never-settleable one blocks nothing", () => {
  // 19 Dec: the 16 Dec 18:00 expiry failed every try (0x5) and stopped the pass, so 17 newer expiries waited for days;
  // and checking one 2-day-old expiry walks ~13 min of history, so a whole pass of old ones held new ones for hours
  const rs = [rec(1000), rec(1000, me, 0, 2n), rec(2000), rec(3000), rec(3000, other), rec(4000, me, 1)];
  const now = 5000;
  assert.equal(nextManual(rs, me, now, new Map(), new Set()), 3000); // newest due (4000 is settled, others' ignored)
  assert.equal(nextManual(rs, me, now, new Map([[3000, now - 300]]), new Set()), 2000); // 3000 failed < 5 min ago
  assert.equal(nextManual(rs, me, now, new Map([[3000, now - 301]]), new Set()), 3000); // retried after 5 min
  assert.equal(nextManual(rs, me, now, new Map([[3000, now]]), new Set([2000])), 1000); // 2000 can never be settled
  assert.equal(nextManual(rs, me, now, new Map(), new Set([1000, 2000, 3000])), undefined);
  assert.equal(nextManual(rs, me, 2899, new Map(), new Set()), 1000); // 2000 opens for manual settlement at 2900
});

test("manual settlement: the program takes only an update published within 15 min after expiry", () => {
  assert.equal(manualAccepts(1000, 1000), true);
  assert.equal(manualAccepts(1900, 1000), true);
  assert.equal(manualAccepts(1901, 1000), false); // Pyth was silent for 15 min: never settleable, do not retry
  assert.equal(manualAccepts(999, 1000), false);
});

test("gas: one batch reads at most 20 new valid wallet addresses and says where the next poll starts", () => {
  const addrs = Array.from({ length: 25 }, () => Keypair.generate().publicKey.toBase58());
  const msgs = [
    { id: "a", message: "not a key" },
    { id: "b", message: other.toBase58() + " " }, // trimmed
    { id: "c", message: other.toBase58() }, // duplicate: counted once
    ...addrs.map((a, i) => ({ id: `m${i}`, message: a })),
  ];
  const b = gasBatch(msgs, 20);
  assert.equal(b.addrs.length, 20);
  assert.equal(b.addrs[0], other.toBase58());
  assert.equal(b.lastId, "m18"); // other + m0..m18 = 20 addresses; m19.. wait for the next poll
  assert.deepEqual(gasBatch([], 20), { addrs: [], lastId: undefined });
  assert.equal(gasBatch([{ id: "x", message: "junk" }], 20).lastId, "x"); // junk is consumed too
});

test("gas caps: 12 h per wallet, and every grant in the append-only log counts toward the hour and day caps", () => {
  const a = me.toBase58();
  const log = [{ to: a, t: 0 }, { to: a, t: 13 * 3600 }]; // the same wallet twice: two grants today
  assert.equal(gasAllowed(log, a, 13 * 3600 + 100, 20, 10), false); // granted < 12 h ago
  assert.equal(gasAllowed(log, other.toBase58(), 13 * 3600 + 100, 20, 3), true);
  assert.equal(gasAllowed(log, other.toBase58(), 13 * 3600 + 100, 20, 2), false); // day cap 2 already used by 2 grants
  assert.equal(gasAllowed(log, other.toBase58(), 13 * 3600 + 100, 1, 10), false); // hour cap
  assert.equal(gasAllowed(log, a, 26 * 3600, 20, 10), true);
});

test("gas daily cap comes from the SOL budget: a share of the spare SOL spread over the days left", () => {
  assert.equal(gasDailyCap(10, 0.05, 10, 0.5), 10); // 10 SOL * 0.5 / 10 days / 0.05 SOL
  assert.equal(gasDailyCap(10, 0.05, 0.5, 0.5), 100); // under a day left: the whole share today
  assert.equal(gasDailyCap(0.04, 0.05, 10, 0.5), 0);
  assert.equal(gasDailyCap(-1, 0.05, 10, 0.5), 0);
});

test("ladder: only our own records count per (expiry, strike), and missing strikes are retried up to the plan", () => {
  const ladder = [10n, 20n, 30n];
  assert.deepEqual(missingStrikes([rec(1000, other, 0, 20n)], me, 1000, ladder), ladder); // someone else's market blocks nothing
  assert.deepEqual(missingStrikes([rec(1000, me, 0, 20n)], me, 1000, ladder), [10n, 30n]); // one failed create is retried
  assert.deepEqual(missingStrikes([rec(1000, me, 0, 10n), rec(2000, me, 0, 20n)], me, 1000, ladder), [20n, 30n]);
  // spot moved since the first strikes were opened: fill up to the planned count, never more
  assert.deepEqual(missingStrikes([rec(1000, me, 0, 11n), rec(1000, me, 0, 21n)], me, 1000, ladder), [10n]);
  assert.deepEqual(missingStrikes([rec(1000, me, 1, 11n), rec(1000, me, 0, 21n), rec(1000, me, 0, 31n)], me, 1000, ladder), []);
});

test("state: an empty or corrupt collected.json is rebuilt from the event log instead of crashing the keeper", () => {
  const dir = mkdtempSync(join(tmpdir(), "keeper-state-"));
  const done = join(dir, "collected.json");
  const events = join(dir, "events.jsonl");
  const ev = (e: object) => JSON.stringify({ at: "2026-12-15T14:00:40.000Z", ...e });
  writeFileSync(events, [ev({ kind: "create", market: "A" }), ev({ kind: "collect", step: "claim_lp_residuals", market: "A" }),
    ev({ kind: "collect", step: "claim_winnings", market: "A" }), ev({ kind: "collect", step: "claim_lp_residuals", market: "B" }),
    ev({ kind: "collect", step: "claim_winnings", market: "C" }), '{"kind":"collect","step":"claim_win'].join("\n")); // last line cut short
  const warnings: string[] = [];
  const load = () => readState(done, () => collectedFromEvents(events), (m) => warnings.push(m));
  assert.deepEqual(load(), ["A", "C"]); // missing file: rebuilt quietly; B only had its residuals claimed, so it is retried
  assert.equal(warnings.length, 0);
  writeFileSync(done, ""); // a write cut short by a crash or a disk error (15 Dec)
  assert.deepEqual(load(), ["A", "C"]);
  writeFileSync(done, '["A", "C');
  assert.deepEqual(load(), ["A", "C"]);
  assert.equal(warnings.length, 2);
  writeFileSync(done, '["A"]');
  assert.deepEqual(load(), ["A"]); // a readable file is the truth
  assert.deepEqual(collectedFromEvents(join(dir, "none.jsonl")), []);
});

test("state: a failed write leaves the previous file whole", () => {
  const dir = mkdtempSync(join(tmpdir(), "keeper-state-"));
  const file = join(dir, "collected.json");
  writeState(file, ["A"]);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), ["A"]);
  assert.equal(existsSync(file + ".tmp"), false);
  mkdirSync(file + ".tmp"); // makes the next write fail, as the disk did with EIO on 15 Dec
  assert.throws(() => writeState(file, ["A", "B"]));
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), ["A"]);
});
