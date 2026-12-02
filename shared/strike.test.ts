import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "buffer";
import { PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import { randomMarketId, strikeUnits, createMarketIx, decodeRecord, decodePyth, decodePushUpdate, fallbackIx, inWindow, pmMarketPda, recordPda, RECORD_LEN, closeOutcomeIxs, yesMintPda, noMintPda, swapStats, pushUpdateFromTx, findPushUpdate, evidenceMatches, SOL_USD_PUSH, PM_AMM_ID } from "./strike.ts";
import { readFileSync } from "node:fs";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import type { Connection } from "@solana/web3.js";

test("market ids are random u64s, so nobody can take them in advance", () => {
  const ids = Array.from({ length: 1000 }, randomMarketId);
  assert.equal(new Set(ids).size, 1000);
  assert.ok(ids.every((x) => x >= 0n && x < 1n << 64n));
  assert.ok(ids.some((x) => x >= 1n << 53n)); // the full 64-bit range, beyond JS number precision
  const { ix, market } = createMarketIx({ creator: PublicKey.default, marketId: (1n << 64n) - 1n, endTs: 1796133600, strike: 7_350_000_000n, seedBps: 5000 });
  assert.equal(ix.data.readBigUInt64LE(1), (1n << 64n) - 1n);
  assert.ok(market.equals(pmMarketPda((1n << 64n) - 1n)));
});

test("strike units are whole cents", () => {
  assert.equal(strikeUnits(73.4), 7_340_000_000n);
  assert.equal(strikeUnits(73.456), 7_346_000_000n);
});

test("create instruction encodes the program layout", () => {
  const creator = new PublicKey("7sFYtdtvdurK2C4DxN92FxLdURC3T9vyit1rSvegazpE");
  const { ix, market } = createMarketIx({ creator, marketId: 42n, endTs: 1796133600, strike: 7_350_000_000n, seedBps: 4321 });
  assert.equal(ix.data.length, 27);
  assert.equal(ix.data[0], 0);
  assert.equal(ix.data.readBigUInt64LE(1), 42n);
  assert.equal(ix.data.readBigInt64LE(9), 1796133600n);
  assert.equal(ix.data.readBigInt64LE(17), 7_350_000_000n);
  assert.equal(ix.data.readUInt16LE(25), 4321);
  assert.equal(ix.keys.length, 15);
  assert.ok(market.equals(pmMarketPda(42n)));
  assert.ok(ix.keys[2].pubkey.equals(recordPda(market)));
});

test("record decoder reads the Rust layout", () => {
  const d = Buffer.alloc(RECORD_LEN);
  d.write("strike01");
  d[9] = 1; d[10] = 2; d.writeUInt16LE(4321, 11);
  d.fill(1, 16, 48); d.fill(2, 48, 80);
  d.writeBigUInt64LE(42n, 80); d.writeBigInt64LE(7_350_000_000n, 88); d.writeBigInt64LE(1796133600n, 96);
  d.writeBigInt64LE(7_300_000_000n, 112); d.writeBigInt64LE(1796133617n, 128); d.fill(3, 152, 184);
  assert.equal(decodeRecord(PublicKey.default, d)!.settleSig, null); // oracle settlements carry no push signature
  d.fill(4, 184, 248);
  const r = decodeRecord(PublicKey.default, d)!;
  assert.equal(RECORD_LEN, 248);
  assert.equal(r.settleSig, bs58.encode(Buffer.alloc(64, 4)));
  assert.equal(r.status, 1); assert.equal(r.outcome, 2); assert.equal(r.seedBps, 4321);
  assert.equal(r.marketId, 42n); assert.equal(r.strike, 7_350_000_000n); assert.equal(r.endTs, 1796133600);
  assert.equal(r.settlePrice, 7_300_000_000n); assert.equal(r.settlePublishTime, 1796133617);
  assert.ok(r.resolver.equals(new PublicKey(Buffer.alloc(32, 3))));
  d[0] = 0;
  assert.equal(decodeRecord(PublicKey.default, d), null);
});

test("Pyth decoder reads the real devnet SOL/USD account", () => {
  const b = Buffer.from("IvEjY51+9M1gMUcENA3t3zcf1CRyFI8kjp0abRpesqw6zYt/1dayQwHvDYtv2izrpB2hXUCV0do5Kg0vjtDGx7wPTPrIwoC1bbo1dbUBAAAA9woeAAAAAAD4////JwAPawAAAAAmAA9rAAAAAEbyrLQBAAAAlBMhAAAAAACKYn4fAAAAAAA=", "base64");
  const p = decodePyth(b);
  assert.equal(p.raw, 7_339_324_858n);
  assert.equal(p.publishTime, 1_796_145_191);
  assert.equal(p.verified, true);
  assert.ok(inWindow(p.publishTime, 1_796_145_191) && !inWindow(p.publishTime, 1_796_145_192));
  assert.ok(inWindow(p.publishTime, 1_796_145_131) && !inWindow(p.publishTime, 1_796_145_130)); // 60 s window
});

test("push-oracle decoder reads a real devnet SOL/USD update transaction", () => {
  // instruction data of tx 5R5SheCHGq8mfvUvkLUzoQTySRVumTLrn84BJ2NhdqvRPX1w5aN4ZhNTtJmtBaZQeCeA73fywiHbW6c4bEGKREfX
  // (pythWSnsw… update_price_feed, block time 1796156573 = 1 Dec 2026 20:22:53 UTC)
  const data = Buffer.from("HAldllaZvHNVAAAAAO8Ni2/aLOukHaFdQJXR2jkqDS+O0MbHvA9M+sjCgLVtAAAAAbYKf6QAAAAAACX5/P////gAAAAAaw8smQAAAABrDyyYAAAAAbZLA+AAAAAAACLbNwwAAACgl2MHH1PHB10hAeqzqn1OuqeUGF8Dnzvy9nZkMJBlwmTdkjxzHgCur6WiBchg9c7KTBxAhj2x8ZBIb1zRozRSsZkkrePBxggbsGZR1ZGFbwWDsxwKq65uVtt8T7BoDb0DnbEx8bchvhk2u4KKEyu8t4jTZTncwuGkrBQezPHn3+suzGPhcdX2R/EoGKBn0fH4jZDhkm0XsvXn6lRLDE+PcngwJeBDaXtewFacoxOIvjkmsEsyCy+GaDiniR4BrDYl5iY6JY1wNXEvIjH7WszkM0Ca7RAtaPO8+7m6qhzIAeo8nMwnHmhivkOVe6aZZFqJAADvDYtv2izrpB2hXUCV0do5Kg0vjtDGx7wPTPrIwoC1bQ==", "base64");
  const u = decodePushUpdate(data)!;
  assert.equal(u.feedId, "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d");
  assert.equal(u.price, 7_349_108_644n);
  assert.equal(u.conf, 2_488_828n);
  assert.equal(u.expo, -8);
  assert.equal(u.publishTime, 1_796_156_569);
  assert.equal(decodePushUpdate(data.subarray(0, 40)), null);
  assert.equal(decodePushUpdate(Buffer.concat([Buffer.alloc(8), data.subarray(8)])), null); // another instruction
});

test("manual settlement instruction carries the declared Pyth update", () => {
  const sig = bs58.encode(Buffer.alloc(64, 9));
  const ix = fallbackIx(PublicKey.default, pmMarketPda(1n), { price: 7_349_108_644n, conf: 2_488_828n, publishTime: 1_796_156_569, sig });
  assert.equal(ix.data.length, 1 + 8 + 8 + 8 + 64);
  // creator, record, authority, market, the Pyth push account (the program refuses while it can still settle), pm-AMM
  assert.ok(ix.keys[4].pubkey.equals(SOL_USD_PUSH) && ix.keys[5].pubkey.equals(PM_AMM_ID));
  assert.equal(ix.data[0], 2);
  assert.equal(ix.data.readBigInt64LE(1), 7_349_108_644n);
  assert.equal(ix.data.readBigUInt64LE(9), 2_488_828n);
  assert.equal(ix.data.readBigInt64LE(17), 1_796_156_569n);
  assert.ok(ix.data.subarray(25).equals(Buffer.alloc(64, 9)));
});

test("outcome token accounts: close empty ones, burn and close the losing side after settlement, keep value", async () => {
  const owner = new PublicKey("7sFYtdtvdurK2C4DxN92FxLdURC3T9vyit1rSvegazpE");
  const market = pmMarketPda(1n);
  const yes = getAssociatedTokenAddressSync(yesMintPda(market), owner);
  const no = getAssociatedTokenAddressSync(noMintPda(market), owner);
  const fake = (bal: Record<string, bigint>) =>
    ({ getTokenAccountBalance: async (a: PublicKey) => (a.toBase58() in bal ? { value: { amount: String(bal[a.toBase58()]) } } : Promise.reject(new Error("could not find account"))) }) as unknown as Connection;
  const kinds = (ixs: { data: Buffer }[]) => ixs.map((i) => ({ 8: "burn", 9: "close" })[i.data[0]]);
  // sold everything before settlement: the empty YES account closes, NO (still worth something) stays
  assert.deepEqual(kinds(await closeOutcomeIxs(fake({ [yes.toBase58()]: 0n, [no.toBase58()]: 5n }), owner, { market, outcome: 0 })), ["close"]);
  // YES won and was claimed (0 left); NO lost: burn its 5 then close both
  assert.deepEqual(kinds(await closeOutcomeIxs(fake({ [yes.toBase58()]: 0n, [no.toBase58()]: 5n }), owner, { market, outcome: 1 })), ["close", "burn", "close"]);
  // unclaimed winnings are never burned; missing accounts are skipped
  assert.deepEqual(kinds(await closeOutcomeIxs(fake({ [yes.toBase58()]: 3n }), owner, { market, outcome: 1 })), []);
});

test("stats: volume is the keeper market vault's balance change, only in a swap the pm-AMM program executed", () => {
  const [trader, fee, vault, other, evil] = [1, 2, 3, 4, 5].map((n) => new PublicKey(Buffer.alloc(32, n)));
  const pm = PM_AMM_ID.toBase58();
  const swapLogs = [`Program ${pm} invoke [1]`, "Program log: Instruction: Swap", "Program Tokenkeg invoke [2]", "Program log: Instruction: Transfer", "Program Tokenkeg success", `Program ${pm} success`];
  const tx = (v: PublicKey, logs: string[], vaultBefore = "250000000", vaultAfter = "259800000") => ({
    transaction: { message: { accountKeys: [trader, fee, v].map((pubkey) => ({ pubkey })) } },
    meta: {
      logMessages: logs,
      preTokenBalances: [{ accountIndex: 1, uiTokenAmount: { amount: "500000" } }, { accountIndex: 2, uiTokenAmount: { amount: vaultBefore } }],
      postTokenBalances: [{ accountIndex: 1, uiTokenAmount: { amount: "600000" } }, { accountIndex: 2, uiTokenAmount: { amount: vaultAfter } }],
    },
  });
  const ours = new Set([vault.toBase58()]);
  assert.deepEqual(swapStats(tx(vault, swapLogs), fee, ours), { trader: trader.toBase58(), fee: 0.1, volume: 9.8 }); // a buy
  assert.equal(swapStats(tx(vault, swapLogs, "259800000", "250000000"), fee, ours)!.volume, 9.8); // a sell pays out
  assert.equal(swapStats(tx(other, swapLogs), fee, ours), null); // not one of the keeper's markets
  // "Instruction: Swap" logged by some other program does not count
  assert.equal(swapStats(tx(vault, [`Program ${evil.toBase58()} invoke [1]`, "Program log: Instruction: Swap", `Program ${evil.toBase58()} success`]), fee, ours), null);
  assert.equal(swapStats(tx(vault, [`Program ${pm} invoke [1]`, "Program log: Instruction: ClaimWinnings", `Program ${pm} success`]), fee, ours), null);
  assert.equal(swapStats(null, fee, ours), null);
});

// Real devnet transactions on the SOL/USD push account around the 01:00 UTC expiry of 2 Dec 2026 (1796173200).
const fixture = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/${n}.json`, import.meta.url), "utf8"));

test("push update found in real transactions of both versions, only when the receiver verified and wrote it", () => {
  const v0 = fixture("push-update-v0"); // version 0, block +19 s
  assert.deepEqual(pushUpdateFromTx(v0), { price: 7_245_568_297n, conf: pushUpdateFromTx(v0)!.conf, publishTime: 1_796_173_215 });
  const v1 = fixture("push-update-v1"); // version 1, block +31 s, seven feeds in one transaction
  assert.equal(pushUpdateFromTx(v1)!.price, 7_245_540_126n);
  assert.equal(pushUpdateFromTx(v1)!.publishTime, 1_796_173_230);
  assert.equal(pushUpdateFromTx(fixture("push-read-v1")), null); // a program reading the price
  // out of date: the push oracle returns without calling the receiver, so nothing was verified or written
  assert.equal(pushUpdateFromTx({ ...v0, meta: { ...v0.meta, innerInstructions: [] } }), null);
  assert.equal(pushUpdateFromTx({ ...v0, meta: { ...v0.meta, err: { InstructionError: [0, "x"] } } }), null);
});

test("push update search fails loudly when a transaction cannot be read", async () => {
  const conn = {
    rpcEndpoint: "http://127.0.0.1:9", // nothing listens here
    getSignaturesForAddress: async () => [{ signature: fixture("push-update-v0").signature, blockTime: 1_796_173_219, err: null }],
  } as unknown as Connection;
  await assert.rejects(findPushUpdate(conn, 1_796_173_200));
});

test("manual settlement evidence: the record must hold exactly what the linked Pyth transaction wrote", () => {
  const tx = fixture("push-update-v0");
  const u = pushUpdateFromTx(tx)!;
  const rec = { settlePrice: u.price, settleConf: u.conf, settlePublishTime: u.publishTime, endTs: 1_796_173_200 };
  assert.equal(evidenceMatches(rec, tx), true);
  assert.equal(evidenceMatches({ ...rec, settlePrice: u.price + 1n }, tx), false); // declared another price
  assert.equal(evidenceMatches({ ...rec, endTs: u.publishTime + 1 }, tx), false); // update from before expiry
  assert.equal(evidenceMatches(rec, fixture("push-read-v1")), false); // the transaction wrote no price
});
