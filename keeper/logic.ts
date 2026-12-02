// Pure decisions of the keeper (no RPC), unit-tested in keeper/logic.test.ts.
import type { PublicKey } from "@solana/web3.js";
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
