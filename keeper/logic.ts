// Pure decisions of the keeper (no RPC), unit-tested in keeper/logic.test.ts.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";
import { FALLBACK_DELAY_SECS, WINDOW_SECS, inWindow } from "../shared/strike.ts";
import type { StrikeRecord } from "../shared/strike.ts";

const ownOpen = (r: StrikeRecord, keeper: PublicKey) => r.status === 0 && r.creator.equals(keeper);

/** Poll the Pyth account every 2 s from 5 s before one of our open expiries until its settlement window closes. */
export const fastPoll = (records: StrikeRecord[], keeper: PublicKey, now: number) =>
  records.some((r) => ownOpen(r, keeper) && now >= r.endTs - 5 && now <= r.endTs + WINDOW_SECS);

/** Our open markets that the price now on chain can settle: expired, and that price published inside the window. */
export const dueToResolve = (records: StrikeRecord[], keeper: PublicKey, now: number, publishTime: number) =>
  records.filter((r) => ownOpen(r, keeper) && r.endTs <= now && inWindow(publishTime, r.endTs));

/** Our markets nobody settled from the oracle: the creator (this keeper) settles them by hand from 15 min after expiry. */
export const dueForManual = (records: StrikeRecord[], keeper: PublicKey, now: number) =>
  records.filter((r) => ownOpen(r, keeper) && now >= r.endTs + FALLBACK_DELAY_SECS);

/** The one expiry to settle by hand in this pass: the newest due one, skipping expiries tried in the last 5 min and
 * those the program can never accept. One per pass, newest first: on 19 Dec the 16 Dec 18:00 expiry failed every
 * try (0x5) and ended each all-expiries pass, so 17 newer ones waited for days; and checking one 2-day-old expiry
 * walks ~13 min of push-account history, so a pass over old ones would hold up new ones for hours. */
export function nextManual(records: StrikeRecord[], keeper: PublicKey, now: number, tried: Map<number, number>, skip: Set<number>) {
  const ts = dueForManual(records, keeper, now).map((r) => r.endTs).filter((t) => !skip.has(t) && now - (tried.get(t) ?? 0) > 300);
  return ts.length ? Math.max(...ts) : undefined;
}

/** The program's bound for manual settlement (program/src/logic.rs settle_manual): the declared Pyth update must be
 * published within 15 min after expiry. When the first update after expiry is later, no valid one exists. */
export const manualAccepts = (publishTime: number, endTs: number) => publishTime >= endTs && publishTime <= endTs + FALLBACK_DELAY_SECS;

const walletAddress = (text: string) => {
  try {
    const pk = new PublicKey(text.trim());
    return PublicKey.isOnCurve(pk.toBytes()) ? pk.toBase58() : null; // a wallet, not a program address
  } catch {
    return null;
  }
};

/** The next gas requests to check: up to `max` distinct wallet addresses, in order. `lastId` is the last ntfy message
 * consumed (junk and duplicates included); the next poll starts after it, so nothing beyond the batch is skipped. */
export function gasBatch(msgs: { id: string; message: string }[], max: number) {
  const addrs: string[] = [];
  let lastId: string | undefined;
  for (const m of msgs) {
    const a = walletAddress(String(m.message));
    if (a && !addrs.includes(a)) {
      if (addrs.length === max) break;
      addrs.push(a);
    }
    lastId = m.id;
  }
  return { addrs, lastId };
}

export type Grant = { to: string; t: number };

/** Once per wallet per 12 h; every grant in the log (re-grants too) counts toward the hourly and daily caps. */
export const gasAllowed = (log: Grant[], to: string, now: number, perHour: number, perDay: number) =>
  !log.some((g) => g.to === to && now - g.t < 12 * 3600) &&
  log.filter((g) => now - g.t < 3600).length < perHour &&
  log.filter((g) => now - g.t < 86_400).length < perDay;

/** Grants per day the budget allows: `share` of the keeper's spare SOL, spread evenly over the days until UNTIL. */
export const gasDailyCap = (spareSol: number, gasSol: number, daysLeft: number, share: number) =>
  Math.max(0, Math.floor((Math.max(0, spareSol) * share) / Math.max(1, daysLeft) / gasSol));

/** Strikes to open now at one expiry: the ladder's strikes that our own records lack, but never more markets in
 * total than the ladder has (spot may have moved since the first ones were opened). Others' markets block nothing. */
export function missingStrikes(records: StrikeRecord[], keeper: PublicKey, endTs: number, ladder: bigint[]) {
  const have = records.filter((r) => r.endTs === endTs && r.creator.equals(keeper)).map((r) => r.strike);
  return ladder.filter((k) => !have.includes(k)).slice(0, Math.max(0, ladder.length - have.length));
}

/** A state file's JSON, or `fallback()` when it is missing, or (with a loud warning) empty or corrupt: on 15 Dec a disk
 * error cut a write short, and JSON.parse("") at startup crash-looped the keeper 1,461 times. */
export function readState<T>(file: string, fallback: () => T, warn: (msg: string) => void): T {
  if (!existsSync(file)) return fallback();
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    warn(`STATE FILE UNREADABLE ${file} (${(e as Error).message}); recovering without it`);
    return fallback();
  }
}

/** Write a state file through a temp file and a rename, so a crash or disk error mid-write leaves the old file whole. */
export function writeState(file: string, data: unknown) {
  writeFileSync(file + ".tmp", JSON.stringify(data));
  renameSync(file + ".tmp", file);
}

/** Markets whose winnings the keeper has claimed, per the event log; lines that do not parse are skipped. */
export function collectedFromEvents(file: string): string[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").flatMap((l) => {
    try {
      const e = JSON.parse(l);
      return e.kind === "collect" && e.step === "claim_winnings" ? [String(e.market)] : [];
    } catch {
      return [];
    }
  });
}
