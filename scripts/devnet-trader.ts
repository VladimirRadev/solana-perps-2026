// Evidence run on devnet: a second wallet buys HIGHER and LOWER on the soonest open Strike market, waits for the
// keeper (or anyone) to settle it from Pyth, then claims the winning side. Signatures go to keeper/state/events.jsonl.
// Run: node scripts/devnet-trader.ts   (env TRADER_KEYPAIR, RPC_URL)
import { createRequire } from "node:module";
import { appendFileSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Connection, Keypair } from "@solana/web3.js";
import { PM_AMM_ID, USDC_MINT, fetchRecords, strikeLabel, timeLabel } from "../shared/strike.ts";

const require = createRequire(import.meta.url);
const { PmAmmClient } = require("@pm-amm/sdk");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");

const conn = new Connection(process.env.RPC_URL ?? "https://api.devnet.solana.com", "confirmed");
const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.TRADER_KEYPAIR ?? join(homedir(), ".config/solana-perps-2026/trader1.json"), "utf8"))));
const client = PmAmmClient.fromProvider(new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" }), PM_AMM_ID, USDC_MINT);
const events = join(import.meta.dirname, "../keeper/state/events.jsonl");
const note = (e: Record<string, unknown>) => {
  console.log(JSON.stringify(e));
  appendFileSync(events, JSON.stringify({ at: new Date().toISOString(), ...e }) + "\n");
};
const now = () => Math.floor(Date.now() / 1000);

const open = (await fetchRecords(conn)).filter((r) => r.status === 0 && r.endTs > now() + 60);
if (!open.length) throw new Error("no open Strike market");
const r = open[0];
console.log(`trading SOL above ${strikeLabel(r.strike)} at ${timeLabel(r.endTs)} market=${r.market.toBase58()}`);
for (const dir of ["usdcToYes", "usdcToNo"] as const) {
  const sig = await client.send.swap(r.market, dir, 5_000_000, 1);
  note({ kind: "trade", wallet: kp.publicKey.toBase58(), market: r.market.toBase58(), dir, usdc: 5, sig });
}
console.log(`waiting for settlement after ${new Date(r.endTs * 1000).toISOString()} …`);
for (;;) {
  const m = await client.fetchMarket(r.market);
  if (m.resolved) break;
  await new Promise((res) => setTimeout(res, 15_000));
}
const sig = await client.send.claimWinnings(r.market);
note({ kind: "claim", wallet: kp.publicKey.toBase58(), market: r.market.toBase58(), sig });
