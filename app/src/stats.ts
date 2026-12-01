// Traction numbers from chain only. Every buy or sell on a Strike market pays the 1% creator fee into one token
// account (FEE_ATA), so that account's transaction list is the trade list; volume = fees / 1%.
import { vaultPda } from "../../shared/strike.ts";
import { FEE_ATA, conn } from "./chain";
import type { Board } from "./chain";

export type Stats = { trades: number; traders: number; volume: number; creatorFees: number; openLiquidity: number; progress: number; partial: boolean };

const CACHE = "strike-stats-v1";
const MAX_SIGS = 2000;

export async function loadStats(board: Board, onUpdate: (s: Stats) => void): Promise<Stats> {
  const open = board.rows.filter((r) => r.rec.status === 0);
  const [fees, vaults] = await Promise.all([
    conn.getTokenAccountBalance(FEE_ATA).then((b) => Number(b.value.amount) / 1e6).catch(() => 0),
    open.length ? conn.getMultipleParsedAccounts(open.map((r) => vaultPda(r.rec.market))) : Promise.resolve({ value: [] }),
  ]);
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

  // signature -> trader (fee payer) or "" when the tx is not a swap; cached per browser
  let cache: Record<string, string> = {};
  try {
    cache = JSON.parse(localStorage.getItem(CACHE) ?? "{}");
  } catch {
    /* private mode or corrupted: start empty */
  }
  const s: Stats = { trades: 0, traders: 0, volume: fees / 0.01, creatorFees: fees, openLiquidity, progress: 0, partial: sigs.length >= MAX_SIGS };
  const todo = sigs.filter((x) => !(x in cache));
  const summarize = () => {
    const traders = new Set<string>();
    let trades = 0;
    for (const x of sigs) if (cache[x]) (trades++, traders.add(cache[x]));
    s.trades = trades;
    s.traders = traders.size;
    s.progress = sigs.length ? 1 - todo.length / sigs.length : 1;
    onUpdate(s);
  };
  summarize();
  while (todo.length) {
    const chunk = todo.splice(0, 10);
    const txs = await conn.getParsedTransactions(chunk, { maxSupportedTransactionVersion: 0 });
    txs.forEach((tx, i) => {
      const isSwap = tx?.meta?.logMessages?.some((l) => l.includes("Instruction: Swap"));
      cache[chunk[i]] = isSwap ? tx!.transaction.message.accountKeys[0].pubkey.toBase58() : "";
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
