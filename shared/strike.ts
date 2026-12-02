// Client for the Strike resolver program (program/src/lib.rs): PDAs, instruction builders, account decoders.
// Plain TypeScript with erasable syntax only, so Node runs it directly and Vite bundles it.
import { Buffer } from "buffer";
import bs58 from "bs58";
import { PublicKey, SystemProgram, SYSVAR_RENT_PUBKEY, TransactionInstruction } from "@solana/web3.js";
import type { Connection } from "@solana/web3.js";
import { createBurnInstruction, createCloseAccountInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";

export const STRIKE_PROGRAM_ID = new PublicKey("B44oiLnJpiY5B6V1H7WTY2vKtYnYZZYhvfbh6GEFTckc");
/** The Strike keeper. Anyone can create Strike markets; the app lists only the keeper's, so nobody can fill the
 * board with odd strikes or expiries. Others' markets still settle permissionlessly through the program. */
export const KEEPER = new PublicKey("7sFYtdtvdurK2C4DxN92FxLdURC3T9vyit1rSvegazpE");
export const PM_AMM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
export const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
export const SOL_USD_PUSH = new PublicKey("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
export const METAPLEX_ID = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
export const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

export const PRICE_SCALE = 1e8; // Pyth SOL/USD exponent is -8
export const CENT = 1_000_000n; // strikes are whole cents
export const WINDOW_SECS = 60; // program/src/logic.rs WINDOW_SECS
export const FALLBACK_DELAY_SECS = 900; // manual settlement opens 15 min after expiry
export const RECORD_LEN = 248;

const seed = (s: string) => Buffer.from(s);
const pda = (seeds: Buffer[], program: PublicKey) => PublicKey.findProgramAddressSync(seeds, program)[0];

export const authorityPda = () => pda([seed("authority")], STRIKE_PROGRAM_ID);
export const recordPda = (market: PublicKey) => pda([seed("strike"), market.toBuffer()], STRIKE_PROGRAM_ID);
export function pmMarketPda(id: bigint): PublicKey {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(id);
  return pda([seed("market"), b], PM_AMM_ID);
}
export const yesMintPda = (m: PublicKey) => pda([seed("yes_mint"), m.toBuffer()], PM_AMM_ID);
export const noMintPda = (m: PublicKey) => pda([seed("no_mint"), m.toBuffer()], PM_AMM_ID);
export const vaultPda = (m: PublicKey) => pda([seed("vault"), m.toBuffer()], PM_AMM_ID);
export const metadataPda = (mint: PublicKey) => pda([seed("metadata"), METAPLEX_ID.toBuffer(), mint.toBuffer()], METAPLEX_ID);

/** Deterministic pm-AMM market id for (expiry, strike): FNV-1a 64, kept below 2^52 so JS numbers hold it exactly.
 * `n` > 0 gives the n-th alternative, used when someone else already took the id (pm-AMM ids are first come). */
export function marketIdFor(endTs: number, strike: bigint, n = 0): bigint {
  let h = 0xcbf29ce484222325n;
  for (const c of Buffer.from(`strike-v1:${endTs}:${strike}${n ? `:${n}` : ""}`)) {
    h ^= BigInt(c);
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h & ((1n << 52n) - 1n);
}

/** USD (number) -> on-chain strike units (1e-8 USD), rounded to whole cents. */
export const strikeUnits = (usd: number): bigint => BigInt(Math.round(usd * 100)) * CENT;

export function createMarketIx(p: { creator: PublicKey; marketId: bigint; endTs: number; strike: bigint; seedBps: number }) {
  const market = pmMarketPda(p.marketId);
  const yes = yesMintPda(market);
  const no = noMintPda(market);
  const data = Buffer.alloc(1 + 8 + 8 + 8 + 2);
  data[0] = 0;
  data.writeBigUInt64LE(p.marketId, 1);
  data.writeBigInt64LE(BigInt(p.endTs), 9);
  data.writeBigInt64LE(p.strike, 17);
  data.writeUInt16LE(p.seedBps, 25);
  const w = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true });
  const r = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });
  const ix = new TransactionInstruction({
    programId: STRIKE_PROGRAM_ID,
    keys: [
      { pubkey: p.creator, isSigner: true, isWritable: true },
      w(authorityPda()),
      w(recordPda(market)),
      w(market),
      r(USDC_MINT),
      w(yes),
      w(no),
      w(vaultPda(market)),
      w(metadataPda(yes)),
      w(metadataPda(no)),
      r(METAPLEX_ID),
      r(SystemProgram.programId),
      r(TOKEN_PROGRAM_ID),
      r(SYSVAR_RENT_PUBKEY),
      r(PM_AMM_ID),
    ],
    data,
  });
  return { ix, market };
}

export function resolveIx(resolver: PublicKey, market: PublicKey): TransactionInstruction {
  return new TransactionInstruction({
    programId: STRIKE_PROGRAM_ID,
    keys: [
      { pubkey: resolver, isSigner: true, isWritable: true },
      { pubkey: recordPda(market), isSigner: false, isWritable: true },
      { pubkey: authorityPda(), isSigner: false, isWritable: false },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: SOL_USD_PUSH, isSigner: false, isWritable: false },
      { pubkey: PM_AMM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]),
  });
}

export type PushUpdate = { sig: string; price: bigint; conf: bigint; publishTime: number };

/** Manual settlement: creator only, from 15 min after expiry. The outcome follows from the declared Pyth update. */
export function fallbackIx(creator: PublicKey, market: PublicKey, ev: PushUpdate): TransactionInstruction {
  const data = Buffer.alloc(1 + 8 + 8 + 8 + 64);
  data[0] = 2;
  data.writeBigInt64LE(ev.price, 1);
  data.writeBigUInt64LE(ev.conf, 9);
  data.writeBigInt64LE(BigInt(ev.publishTime), 17);
  Buffer.from(bs58.decode(ev.sig)).copy(data, 25);
  return new TransactionInstruction({
    programId: STRIKE_PROGRAM_ID,
    keys: [
      { pubkey: creator, isSigner: true, isWritable: true },
      { pubkey: recordPda(market), isSigner: false, isWritable: true },
      { pubkey: authorityPda(), isSigner: false, isWritable: false },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: SOL_USD_PUSH, isSigner: false, isWritable: false },
      { pubkey: PM_AMM_ID, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export type StrikeRecord = {
  address: PublicKey;
  status: number; // 0 open, 1 settled by oracle, 2 settled manually by the creator
  outcome: number; // 0 none, 1 YES, 2 NO
  seedBps: number;
  market: PublicKey;
  creator: PublicKey;
  marketId: bigint;
  strike: bigint;
  endTs: number;
  createdTs: number;
  settlePrice: bigint;
  settleConf: bigint;
  settlePublishTime: number;
  settleSlot: number;
  resolvedTs: number;
  resolver: PublicKey;
  settleSig: string | null; // manual settlement: the Pyth push transaction the declared price came from
};

export function decodeRecord(address: PublicKey, d: Buffer): StrikeRecord | null {
  if (d.length < RECORD_LEN || d.subarray(0, 8).toString() !== "strike01") return null;
  const pk = (o: number) => new PublicKey(d.subarray(o, o + 32));
  return {
    address,
    status: d[9],
    outcome: d[10],
    seedBps: d.readUInt16LE(11),
    market: pk(16),
    creator: pk(48),
    marketId: d.readBigUInt64LE(80),
    strike: d.readBigInt64LE(88),
    endTs: Number(d.readBigInt64LE(96)),
    createdTs: Number(d.readBigInt64LE(104)),
    settlePrice: d.readBigInt64LE(112),
    settleConf: d.readBigUInt64LE(120),
    settlePublishTime: Number(d.readBigInt64LE(128)),
    settleSlot: Number(d.readBigUInt64LE(136)),
    resolvedTs: Number(d.readBigInt64LE(144)),
    resolver: pk(152),
    settleSig: d.subarray(184, 248).some((b) => b !== 0) ? bs58.encode(d.subarray(184, 248)) : null,
  };
}

/** All Strike records, or only those of one creator (filtered by the RPC node: creator is at byte 48). */
export async function fetchRecords(conn: Connection, creator?: PublicKey): Promise<StrikeRecord[]> {
  const filters = [{ dataSize: RECORD_LEN }, ...(creator ? [{ memcmp: { offset: 48, bytes: creator.toBase58() } }] : [])];
  const accs = await conn.getProgramAccounts(STRIKE_PROGRAM_ID, { filters });
  return accs
    .map((a) => decodeRecord(a.pubkey, Buffer.from(a.account.data)))
    .filter((r): r is StrikeRecord => r !== null)
    .sort((a, b) => a.endTs - b.endTs || Number(a.strike - b.strike));
}

export type PythPrice = { price: number; conf: number; publishTime: number; raw: bigint; verified: boolean };

/** Decode a Pyth PriceUpdateV2 account (see program/src/logic.rs for the layout). */
export function decodePyth(d: Buffer): PythPrice {
  let o = 40;
  const verified = d[o] === 1;
  o += verified ? 1 : 2;
  o += 32; // feed id
  const raw = d.readBigInt64LE(o);
  return {
    raw,
    price: Number(raw) / PRICE_SCALE,
    conf: Number(d.readBigUInt64LE(o + 8)) / PRICE_SCALE,
    publishTime: Number(d.readBigInt64LE(o + 20)),
    verified,
  };
}

/** The same rule as the program: the price must be published in [endTs, endTs + 60 s]. */
export const inWindow = (publishTime: number, endTs: number) => publishTime >= endTs && publishTime <= endTs + WINDOW_SECS;

export const usd = (units: bigint) => Number(units) / PRICE_SCALE;
export const strikeLabel = (units: bigint) => `$${usd(units).toFixed(2)}`;
export const timeLabel = (ts: number) => new Date(ts * 1000).toISOString().slice(11, 16) + " UTC";

/** Public ntfy.sh topic where the web app posts a burner address that needs devnet SOL; the keeper reads it. */
export const GAS_TOPIC = "strike-pm-amm-devnet-gas-k7q2";

export const PUSH_ORACLE_ID = new PublicKey("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");
export const PYTH_RECEIVER_ID = new PublicKey("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
export const SOL_USD_FEED = "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
const UPDATE_PRICE_FEED = Buffer.from([28, 9, 93, 150, 86, 153, 188, 115]);

/**
 * Decode the push oracle's update_price_feed instruction data: disc(8), message (u32 length + bytes), proof, treasury,
 * shard, feed id. The message is a big-endian Pyth PriceFeedMessage: type 0, feed id, price, conf, exponent,
 * publish time, ...
 */
export function decodePushUpdate(data: Uint8Array) {
  const d = Buffer.from(data);
  if (d.length < 12 || !d.subarray(0, 8).equals(UPDATE_PRICE_FEED)) return null;
  const m = d.subarray(12, 12 + d.readUInt32LE(8));
  if (m.length < 1 + 32 + 28 || m[0] !== 0) return null;
  return {
    feedId: m.subarray(1, 33).toString("hex"),
    price: m.readBigInt64BE(33),
    conf: m.readBigUInt64BE(41),
    expo: m.readInt32BE(49),
    publishTime: Number(m.readBigInt64BE(53)),
  };
}

/** A getTransaction result in "json" encoding, any transaction version. */
export type RpcTx = {
  transaction: { message: { accountKeys: string[]; instructions: { programIdIndex: number; accounts: number[]; data: string }[] } };
  meta: {
    err: unknown;
    loadedAddresses?: { writable: string[]; readonly: string[] } | null;
    innerInstructions?: { index: number; instructions: { programIdIndex: number }[] }[] | null;
  } | null;
};

/**
 * The SOL/USD price a push-oracle transaction wrote to the canonical account, or null. Accepted only when the
 * update instruction targets SOL_USD_PUSH, carries the SOL/USD feed, and called the Pyth receiver: the receiver
 * verifies the Wormhole proof and writes the account. An out-of-date update succeeds without that call, writing
 * nothing, so a stale or forged one is never accepted.
 */
export function pushUpdateFromTx(tx: RpcTx | null) {
  if (!tx?.meta || tx.meta.err) return null;
  const keys = [...tx.transaction.message.accountKeys, ...(tx.meta.loadedAddresses?.writable ?? []), ...(tx.meta.loadedAddresses?.readonly ?? [])];
  for (const [i, ix] of tx.transaction.message.instructions.entries()) {
    if (keys[ix.programIdIndex] !== PUSH_ORACLE_ID.toBase58() || !ix.accounts.some((a) => keys[a] === SOL_USD_PUSH.toBase58())) continue;
    const u = decodePushUpdate(bs58.decode(ix.data));
    const verified = tx.meta.innerInstructions?.some((g) => g.index === i && g.instructions.some((x) => keys[x.programIdIndex] === PYTH_RECEIVER_ID.toBase58()));
    if (u && verified && u.feedId === SOL_USD_FEED && u.expo === -8) return { price: u.price, conf: u.conf, publishTime: u.publishTime };
  }
  return null;
}

/** getTransaction over raw JSON-RPC (web3.js 1.x rejects version-1 transactions). Waits out rate limits (HTTP 429,
 * up to 6 tries); any other failure throws. */
export async function fetchTx(endpoint: string, sig: string): Promise<RpcTx> {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [sig, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }] }),
    });
    if (res.status === 429 && attempt < 6) {
      await new Promise((r) => setTimeout(r, 2000 * attempt));
      continue;
    }
    const j = await res.json().catch(() => ({}));
    if (!res.ok || j.error || !j.result) throw new Error(`cannot read transaction ${sig}: ${j.error?.message ?? res.status}`);
    return j.result;
  }
}

/**
 * The first SOL/USD push update published at or after `endTs`, with its transaction signature: walks the push
 * account's history back to `endTs`, then forward. Most transactions there only read the price and are skipped.
 * Any read failure throws (the caller retries later) rather than skipping a transaction that may hold the update.
 */
export async function findPushUpdate(conn: Connection, endTs: number): Promise<PushUpdate | null> {
  const sigs: { signature: string; blockTime?: number | null }[] = [];
  let before: string | undefined;
  for (;;) {
    const page = await conn.getSignaturesForAddress(SOL_USD_PUSH, { before, limit: 1000 }, "confirmed");
    sigs.push(...page.filter((s) => !s.err));
    if (page.length < 1000 || (page[page.length - 1].blockTime ?? 0) < endTs) break;
    before = page[page.length - 1].signature;
  }
  for (const s of sigs.filter((s) => (s.blockTime ?? 0) >= endTs).reverse()) {
    const u = pushUpdateFromTx(await fetchTx(conn.rpcEndpoint, s.signature));
    if (u && u.publishTime >= endTs) return { sig: s.signature, ...u };
  }
  return null;
}

/**
 * Give back the rent of a wallet's YES/NO token accounts for one market (about 0.002 SOL each): close each empty
 * one; after settlement also burn the losing side (worth nothing then) and close it. Tokens with value are kept.
 */
export async function closeOutcomeIxs(conn: Connection, owner: PublicKey, r: { market: PublicKey; outcome: number }) {
  const ixs: TransactionInstruction[] = [];
  for (const [mint, losing] of [[yesMintPda(r.market), r.outcome === 2], [noMintPda(r.market), r.outcome === 1]] as const) {
    const ata = getAssociatedTokenAddressSync(mint, owner);
    const bal = await conn.getTokenAccountBalance(ata).then((b) => BigInt(b.value.amount), () => null);
    if (bal === null || (bal > 0n && !losing)) continue;
    if (bal > 0n) ixs.push(createBurnInstruction(ata, mint, owner, bal));
    ixs.push(createCloseAccountInstruction(ata, owner, owner));
  }
  return ixs;
}

type ParsedTxLike = {
  transaction: { message: { accountKeys: { pubkey: PublicKey }[] } };
  meta: { logMessages?: string[] | null; preTokenBalances?: TokenBal[] | null; postTokenBalances?: TokenBal[] | null } | null;
} | null;
type TokenBal = { accountIndex: number; uiTokenAmount: { amount: string } };

/** True when the pm-AMM program itself logged "Instruction: Swap" (another program can print the same text). */
const pmAmmSwapped = (logs: string[]) => {
  const stack: string[] = [];
  for (const l of logs) {
    const m = l.match(/^Program (\w+) (invoke \[\d+\]|success|failed)/);
    if (m) m[2].startsWith("invoke") ? stack.push(m[1]) : stack.pop();
    else if (l === "Program log: Instruction: Swap" && stack[stack.length - 1] === PM_AMM_ID.toBase58()) return true;
  }
  return false;
};

/** For the Stats tab: one swap executed by pm-AMM on one of the keeper's markets (`vaults` = their vault addresses):
 * the trader (fee payer), the creator fee (the fee account's balance change) and the volume (the market vault's
 * balance change, whichever direction). null for anything else. */
export function swapStats(tx: ParsedTxLike, feeAta: PublicKey, vaults: Set<string>) {
  if (!tx?.meta?.logMessages || !pmAmmSwapped(tx.meta.logMessages)) return null;
  const keys = tx.transaction.message.accountKeys.map((k) => k.pubkey.toBase58());
  const v = keys.findIndex((k) => vaults.has(k));
  if (v < 0) return null;
  const bal = (i: number, list?: TokenBal[] | null) => Number(list?.find((b) => b.accountIndex === i)?.uiTokenAmount.amount ?? 0);
  const delta = (i: number) => bal(i, tx.meta!.postTokenBalances) - bal(i, tx.meta!.preTokenBalances);
  return { trader: keys[0], fee: delta(keys.indexOf(feeAta.toBase58())) / 1e6, volume: Math.abs(delta(v)) / 1e6 };
}

/** Manual settlement evidence check for the app: the record holds exactly the price, confidence and publish time
 * that the linked transaction verified and wrote, published at or after expiry. */
export function evidenceMatches(r: { settlePrice: bigint; settleConf: bigint; settlePublishTime: number; endTs: number }, tx: RpcTx | null) {
  const u = pushUpdateFromTx(tx);
  return !!u && u.price === r.settlePrice && u.conf === r.settleConf && u.publishTime === r.settlePublishTime && u.publishTime >= r.endTs;
}
