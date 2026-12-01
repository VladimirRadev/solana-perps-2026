// Client for the Strike resolver program (program/src/lib.rs): PDAs, instruction builders, account decoders.
// Plain TypeScript with erasable syntax only, so Node runs it directly and Vite bundles it.
import { Buffer } from "buffer";
import { PublicKey, SystemProgram, SYSVAR_RENT_PUBKEY, TransactionInstruction } from "@solana/web3.js";
import type { Connection } from "@solana/web3.js";

export const STRIKE_PROGRAM_ID = new PublicKey("B44oiLnJpiY5B6V1H7WTY2vKtYnYZZYhvfbh6GEFTckc");
export const PM_AMM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
export const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
export const SOL_USD_PUSH = new PublicKey("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
export const METAPLEX_ID = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
export const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

export const PRICE_SCALE = 1e8; // Pyth SOL/USD exponent is -8
export const CENT = 1_000_000n; // strikes are whole cents
export const WINDOW_SECS = 60; // program/src/logic.rs WINDOW_SECS
export const FALLBACK_DELAY_SECS = 86_400;
export const RECORD_LEN = 184;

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

/** Deterministic pm-AMM market id for (expiry, strike): FNV-1a 64, kept below 2^52 so JS numbers hold it exactly. */
export function marketIdFor(endTs: number, strike: bigint): bigint {
  let h = 0xcbf29ce484222325n;
  for (const c of Buffer.from(`strike-v1:${endTs}:${strike}`)) {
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

/** outcome: 1 = YES, 2 = NO. Creator only, 24 h after expiry. */
export function fallbackIx(creator: PublicKey, market: PublicKey, outcome: 1 | 2): TransactionInstruction {
  return new TransactionInstruction({
    programId: STRIKE_PROGRAM_ID,
    keys: [
      { pubkey: creator, isSigner: true, isWritable: true },
      { pubkey: recordPda(market), isSigner: false, isWritable: true },
      { pubkey: authorityPda(), isSigner: false, isWritable: false },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: PM_AMM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([2, outcome]),
  });
}

export type StrikeRecord = {
  address: PublicKey;
  status: number; // 0 open, 1 resolved by oracle, 2 creator fallback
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
  };
}

export async function fetchRecords(conn: Connection): Promise<StrikeRecord[]> {
  const accs = await conn.getProgramAccounts(STRIKE_PROGRAM_ID, { filters: [{ dataSize: RECORD_LEN }] });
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
