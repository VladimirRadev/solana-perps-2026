// Render docs/evidence.md from the keeper's and the trader's event log (keeper/state/events.jsonl).
// Run: node scripts/evidence.ts
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const events = readFileSync(join(root, "keeper/state/events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const tx = (s: string) => `[${s.slice(0, 10)}…](https://solscan.io/tx/${s}?cluster=devnet)`;
const acc = (a: string) => `[${a.slice(0, 6)}…](https://solscan.io/account/${a}?cluster=devnet)`;
const utc = (ts: number) => new Date(ts * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";
const usd = (u: string) => `$${(Number(u) / 1e8).toFixed(2)}`;

const section = (title: string, kind: string, cols: string, row: (e: any) => string) => {
  const rows = events.filter((e) => e.kind === kind);
  return rows.length ? `## ${title} (${rows.length})\n\n| ${cols} |\n|${cols.split("|").map(() => "---").join("|")}|\n${rows.map(row).join("\n")}\n` : "";
};

const md = `# Devnet evidence

Real devnet transactions of the full cycle, generated from the keeper's and the test trader's logs by
\`node scripts/evidence.ts\`. Every link opens Solscan on devnet. Times are UTC.

${section("Create (Strike program → pm-AMM initialize_market, plus deposit_liquidity)", "create", "time | strike | expiry | seed | market | tx", (e) => `| ${e.at.slice(0, 19)} | ${usd(e.strike)} | ${utc(e.endTs)} | ${(e.seedBps / 100).toFixed(2)}% | ${acc(e.market)} | ${tx(e.sig)} |`)}
${section("Trade (pm-AMM swap)", "trade", "time | wallet | side | mUSDC | market | tx", (e) => `| ${e.at.slice(0, 19)} | ${acc(e.wallet)} | ${e.dir === "usdcToYes" ? "HIGHER (YES)" : "LOWER (NO)"} | ${e.usdc} | ${acc(e.market)} | ${tx(e.sig)} |`)}
${section("Resolve (Strike program reads Pyth → pm-AMM resolve_market)", "resolve", "time | strike | expiry | market | tx", (e) => `| ${e.at.slice(0, 19)} | ${usd(e.strike)} | ${utc(e.endTs)} | ${acc(e.market)} | ${tx(e.sig)} |`)}
${section("Claim (pm-AMM claim_winnings)", "claim", "time | wallet | market | tx", (e) => `| ${e.at.slice(0, 19)} | ${acc(e.wallet)} | ${acc(e.market)} | ${tx(e.sig)} |`)}
${section("Keeper collects its liquidity (claim_lp_residuals + claim_winnings)", "collect", "time | market | tx", (e) => `| ${e.at.slice(0, 19)} | ${acc(e.market)} | ${tx(e.sig)} |`)}
${section("Gas station grants", "gas", "time | wallet | tx", (e) => `| ${e.at.slice(0, 19)} | ${acc(e.to)} | ${tx(e.sig)} |`)}
`;
writeFileSync(join(root, "docs/evidence.md"), md.replace(/\n{3,}/g, "\n\n"));
console.log("wrote docs/evidence.md:", events.length, "events");
