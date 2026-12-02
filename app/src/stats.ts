// Traction numbers from chain only. Every buy or sell on a Strike market pays the 1% creator fee into one token
// account (FEE_ATA), so that account's transaction list is the trade list. Only swaps on the keeper's markets count;
// creator fees = the sum of each swap's fee (the fee account's balance change in that transaction), volume = fees / 1%.
import { swapFee, vaultPda } from "../../shared/strike.ts";
import { FEE_ATA, conn } from "./chain";
import type { Board } from "./chain";

export type Stats = { trades: number; traders: number; volume: number; creatorFees: number; openLiquidity: number; progress: number; partial: boolean };

const CACHE = "strike-stats-v2";
const MAX_SIGS = 2000;

export async function loadStats(board: Board, onUpdate: (s: Stats) => void): Promise<Stats> {
  const open = board.rows.filter((r) => r.rec.status === 0);
  const markets = new Set(board.rows.map((r) => r.rec.market.toBase58()));
  const vaults = open.length ? await conn.getMultipleParsedAccounts(open.map((r) => vaultPda(r.rec.market))) : { value: [] };
  const openLiquidity = vaults.value.reduce((s, a) => {
    const d = a?.data as { parsed?: { info?: { tokenAmount?: { uiAmount?: number } } } } | undefined;
    return s + (d?.parsed?.info?.tokenAmount?.uiAmount ?? 0);
  }, 0);

  const sigs: string[] = [];
  let before: string | undefined;
  while (sigs.length < MAX_SIGS) {
    const page = await conn.getSignaturesForAddress(FEE_ATA, { before, limit: 1000 });
    sigs.push(...page.filter((s) => !s.err).map((s) => s.signature));
    if (page.length < 1000) break;
    before = page[page.length - 1].signature;
  }

  // signature -> [trader (fee payer), creator fee in mUSDC], or null when the tx is not a swap on a keeper market;
  // cached per browser
  let cache: Record<string, [string, number] | null> = {};
  try {
    cache = JSON.parse(localStorage.getItem(CACHE) ?? "{}");
  } catch {
    /* private mode or corrupted: start empty */
  }
  const s: Stats = { trades: 0, traders: 0, volume: 0, creatorFees: 0, openLiquidity, progress: 0, partial: sigs.length >= MAX_SIGS };
  const todo = sigs.filter((x) => !(x in cache));
  const summarize = () => {
    const traders = new Set<string>();
    let trades = 0;
    let fees = 0;
    for (const x of sigs) {
      const c = cache[x];
      if (!c) continue;
      trades++;
      traders.add(c[0]);
      fees += c[1];
    }
    s.trades = trades;
    s.traders = traders.size;
    s.creatorFees = fees;
    s.volume = fees / 0.01;
    s.progress = sigs.length ? 1 - todo.length / sigs.length : 1;
    onUpdate(s);
  };
  summarize();
  while (todo.length) {
    const chunk = todo.splice(0, 10);
    const txs = await conn.getParsedTransactions(chunk, { maxSupportedTransactionVersion: 0 });
    txs.forEach((tx, i) => {
      const f = swapFee(tx, FEE_ATA, markets);
      cache[chunk[i]] = f && [f.trader, f.fee];
    });
    try {
      localStorage.setItem(CACHE, JSON.stringify(cache));
    } catch {
      /* storage full or blocked: keep going in memory */
    }
    summarize();
    await new Promise((r) => setTimeout(r, 1200)); // stay under the public RPC rate limit
  }
  s.progress = 1;
  onUpdate(s);
  return s;
}
