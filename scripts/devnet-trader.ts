// Evidence run on devnet: a second wallet buys HIGHER and LOWER on the soonest open Strike market at the pm-AMM
// quote, waits for the keeper (or anyone) to settle it from Pyth, then claims the winning side. Each step is appended
// to keeper/state/events.jsonl, which scripts/evidence.ts turns into docs/evidence.md.
// The trader gets its fee SOL from the keeper (the same way the gas station funds judges' wallets).
// Run: node scripts/devnet-trader.ts   (env TRADER_KEYPAIR, KEEPER_KEYPAIR, RPC_URL, STATE_DIR, USDC per side: AMOUNT)
import { createRequire } from "node:module";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Connection, Keypair, LAMPORTS_PER_SOL, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import type { PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PM_AMM_ID, USDC_MINT, fetchRecords, noMintPda, strikeLabel, timeLabel, yesMintPda } from "../shared/strike.ts";
import { minOutput, quoteSwap } from "../vendor/pm-amm-kit/pm-amm-helpers.ts";

const require = createRequire(import.meta.url);
const { PmAmmClient } = require("@pm-amm/sdk");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");

const dir = join(homedir(), ".config/solana-perps-2026");
const load = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, "utf8"))));
const conn = new Connection(process.env.RPC_URL ?? "https://api.devnet.solana.com", "confirmed");
const trader = load(process.env.TRADER_KEYPAIR ?? join(dir, "trader1.json"));
const keeper = load(process.env.KEEPER_KEYPAIR ?? join(dir, "keeper.json"));
const AMOUNT = Number(process.env.AMOUNT ?? "5") * 1e6;
const client = PmAmmClient.fromProvider(new AnchorProvider(conn, new Wallet(trader), { commitment: "confirmed" }), PM_AMM_ID, USDC_MINT);
const stateDir = process.env.STATE_DIR ?? join(import.meta.dirname, "../keeper/state"); // same as the keeper's
mkdirSync(stateDir, { recursive: true });
const note = (e: Record<string, unknown>) => {
  console.log(JSON.stringify(e));
  appendFileSync(join(stateDir, "events.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...e }) + "\n");
};
const now = () => Math.floor(Date.now() / 1000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tokens = (mint: PublicKey) =>
  conn.getTokenAccountBalance(getAssociatedTokenAddressSync(mint, trader.publicKey)).then((b) => Number(b.value.amount), () => 0);

// fee SOL: 3 token accounts (~0.002 each) + fees
if ((await conn.getBalance(trader.publicKey)) < 0.015 * LAMPORTS_PER_SOL) {
  const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: keeper.publicKey, toPubkey: trader.publicKey, lamports: 0.02 * LAMPORTS_PER_SOL }));
  note({ kind: "gas", to: trader.publicKey.toBase58(), sig: await sendAndConfirmTransaction(conn, tx, [keeper], { commitment: "confirmed" }) });
}

const open = (await fetchRecords(conn, keeper.publicKey)).filter((r) => r.status === 0 && r.endTs > now() + 120);
if (!open.length) throw new Error("no Strike market open for more than 2 minutes; is the keeper running?");
const r = open[0];
console.log(`trading SOL above ${strikeLabel(r.strike)} at ${timeLabel(r.endTs)} market=${r.market.toBase58()}`);
for (const side of ["usdcToYes", "usdcToNo"] as const) {
  const mint = side === "usdcToYes" ? yesMintPda(r.market) : noMintPda(r.market);
  const q = quoteSwap(await client.fetchMarket(r.market), side, AMOUNT);
  const before = await tokens(mint);
  const sig = await client.send.swap(r.market, side, AMOUNT, minOutput(q, 150));
  const got = (await tokens(mint)) - before;
  note({ kind: "trade", wallet: trader.publicKey.toBase58(), market: r.market.toBase58(), dir: side, usdc: AMOUNT / 1e6, quoted: q.out / 1e6, received: got / 1e6, sig });
}

console.log(`waiting for settlement after ${new Date(r.endTs * 1000).toISOString()} …`);
while (!(await client.fetchMarket(r.market)).resolved) await sleep(15_000);
const usdc = () => tokens(USDC_MINT);
const u0 = await usdc();
const sig = await client.send.claimWinnings(r.market);
note({ kind: "claim", wallet: trader.publicKey.toBase58(), market: r.market.toBase58(), usdc: ((await usdc()) - u0) / 1e6, sig });
