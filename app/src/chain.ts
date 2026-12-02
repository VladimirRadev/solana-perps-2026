// Reads and writes against devnet: Strike records, pm-AMM markets, the Pyth price, a wallet's positions.
import { ComputeBudgetProgram, Connection, PublicKey } from "@solana/web3.js";
import { PmAmmClient } from "@pm-amm/sdk";
import type { MarketAccount, SwapDirection } from "@pm-amm/sdk";
import {
  KEEPER,
  PM_AMM_ID,
  SOL_USD_PUSH,
  TOKEN_PROGRAM_ID,
  USDC_MINT,
  WINDOW_SECS,
  authorityPda,
  closeOutcomeIxs,
  decodePyth,
  fetchRecords,
  noMintPda,
  resolveIx,
  yesMintPda,
} from "../../shared/strike.ts";
import type { PythPrice, StrikeRecord } from "../../shared/strike.ts";
import { fetchMarkets, marketState, minOutput, quoteSwap } from "../../vendor/pm-amm-kit/pm-amm-helpers";
import type { MarketState } from "../../vendor/pm-amm-kit/pm-amm-helpers";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";

export const RPC = new URLSearchParams(location.search).get("rpc") ?? "https://api.devnet.solana.com";
/** Where manual-settlement evidence (Pyth push transactions) is read: the same RPC, unless a local test sets ?history=. */
export const HISTORY_RPC = new URLSearchParams(location.search).get("history") ?? RPC;
export const conn = new Connection(RPC, "confirmed");
export const readClient: PmAmmClient = PmAmmClient.readOnly(conn, PM_AMM_ID, USDC_MINT);
export const FEE_ATA = getAssociatedTokenAddressSync(USDC_MINT, authorityPda(), true);

export const solscan = (kind: "tx" | "account", id: string) => `https://solscan.io/${kind}/${id}?cluster=devnet`;
export const short = (s: string) => `${s.slice(0, 4)}…${s.slice(-4)}`;

export type Row = { rec: StrikeRecord; m: MarketAccount | null; st: MarketState | null };
export type Board = { rows: Row[]; pyth: PythPrice; loadedAt: number };

let recCache: { at: number; recs: StrikeRecord[] } = { at: 0, recs: [] };

/** One board refresh: records (cached 30 s unless an expiry passed), live pm-AMM markets, Pyth price. 3 RPC calls. */
export async function loadBoard(): Promise<Board> {
  const now = Date.now() / 1000;
  const expiryPassed = recCache.recs.some((r) => r.status === 0 && r.endTs <= now && now <= r.endTs + WINDOW_SECS + 60);
  if (now - recCache.at > 30 || expiryPassed) recCache = { at: now, recs: await fetchRecords(conn, KEEPER) };
  const recs = recCache.recs;
  // pm-AMM accounts only for markets that are open or settled in the last 6 hours (history uses the records)
  const live = recs.filter((r) => r.status === 0 || now - r.resolvedTs < 6 * 3600);
  const [ms, pythAcc] = await Promise.all([
    live.length ? fetchMarkets(readClient, live.map((r) => r.market)) : Promise.resolve([]),
    conn.getAccountInfo(SOL_USD_PUSH),
  ]);
  const byKey = new Map(live.map((r, i) => [r.market.toBase58(), ms[i]]));
  const rows = recs.map((rec) => {
    const m = byKey.get(rec.market.toBase58()) ?? null;
    return { rec, m, st: m ? marketState(m) : null };
  });
  return { rows, pyth: decodePyth(Buffer.from(pythAcc!.data)), loadedAt: now };
}

export type Position = { rec: StrikeRecord; side: "yes" | "no"; amount: number; tokenAccount: PublicKey };

/** All Strike outcome tokens a wallet holds, from ONE getParsedTokenAccountsByOwner call. */
export async function loadPositions(owner: PublicKey, recs: StrikeRecord[]): Promise<{ positions: Position[]; usdc: number; sol: number }> {
  const mintToRec = new Map<string, { rec: StrikeRecord; side: "yes" | "no" }>();
  for (const rec of recs) {
    mintToRec.set(yesMintPda(rec.market).toBase58(), { rec, side: "yes" });
    mintToRec.set(noMintPda(rec.market).toBase58(), { rec, side: "no" });
  }
  const [toks, lamports] = await Promise.all([conn.getParsedTokenAccountsByOwner(owner, { programId: TOKEN_PROGRAM_ID }), conn.getBalance(owner)]);
  let usdc = 0;
  const positions: Position[] = [];
  for (const t of toks.value) {
    const info = t.account.data.parsed.info;
    const amount = Number(info.tokenAmount.amount) / 1e6;
    if (info.mint === USDC_MINT.toBase58()) usdc += amount;
    const hit = mintToRec.get(info.mint);
    if (hit && amount > 0) positions.push({ ...hit, amount, tokenAccount: t.pubkey });
  }
  positions.sort((a, b) => b.rec.endTs - a.rec.endTs);
  return { positions, usdc, sol: lamports / 1e9 };
}

export const SLIPPAGE_BPS = 150;

/** Buy or sell with an exact quote and 1.5% slippage (the kit's quote reproduces the program's math). */
export async function swap(client: PmAmmClient, market: PublicKey, dir: SwapDirection, amountRaw: number) {
  const m = await client.fetchMarket(market);
  if (!m) throw new Error("market not found");
  const q = quoteSwap(m, dir, amountRaw);
  const sig: string = await client.send.swap(market, dir, amountRaw, minOutput(q, SLIPPAGE_BPS));
  return { sig, out: q.out / 1e6 };
}

/** After a full sell or a claim, close the wallet's emptied YES/NO token accounts (after settlement the losing side
 * is burned first) to give back their rent, about 0.002 SOL each. Best effort: the trade itself is already done. */
export async function closeEmpty(client: PmAmmClient, rec: StrikeRecord) {
  const ixs = await closeOutcomeIxs(conn, client.walletPubkey(), rec).catch(() => []);
  if (ixs.length) await client.sendIxs(ixs).catch(() => undefined);
}

export const quote = (m: MarketAccount, dir: SwapDirection, amountRaw: number) => quoteSwap(m, dir, amountRaw);

/** Anyone can settle an expired market: the Strike program checks the Pyth price and resolves through pm-AMM. */
export async function settle(client: PmAmmClient, market: PublicKey): Promise<string> {
  return client.sendIxs([ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }), resolveIx(client.walletPubkey(), market)]);
}

/** Readable Anchor / program errors. */
export function errText(e: unknown): string {
  const s = String((e as Error)?.message ?? e);
  if (s.includes("6007") || s.includes("SlippageExceeded")) return "Price moved, try again";
  if (s.includes("6002") || s.includes("MarketExpired")) return "This market has expired";
  if (s.includes("6003")) return "Not expired yet";
  if (s.includes("0x5") && s.includes("Strike")) return "No valid Pyth price in the settlement window yet";
  if (s.includes("insufficient lamports") || s.includes("debit an account") || s.includes("no record of a prior credit")) return "Not enough devnet SOL for fees";
  if (s.includes("0x1") && s.includes("insufficient funds")) return "Not enough mUSDC";
  return s.split("\n")[0].slice(0, 140);
}
