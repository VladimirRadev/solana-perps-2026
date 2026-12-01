import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import type { StrikeRecord } from "../shared/strike.ts";
import { dueToResolve, fastPoll } from "./logic.ts";

const me = Keypair.generate().publicKey;
const other = Keypair.generate().publicKey;
const rec = (endTs: number, creator = me, status = 0) => ({ endTs, creator, status, strike: 1n }) as unknown as StrikeRecord;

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
