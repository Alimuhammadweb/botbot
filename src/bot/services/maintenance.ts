/**
 * Replaces the Python bot's startup recovery (recover_stuck, collector.recover, announce_unsent).
 * Runs opportunistically (throttled, shared across instances) after incoming updates and once a day
 * from the Vercel cron (the Hobby plan allows one cron run per day).
 */
import { logger } from "@/lib/logger";
import { redact } from "@/lib/redact";
import { recoverStuck } from "../db/posts";
import { claimThrottle, purgeOldUpdates } from "../db/updates";
import type { Deps } from "../deps";
import { announceUnsent } from "../handlers/common";
import { sweepAlbums } from "./albums";

/** A publish cannot legitimately run longer than the function limit (300 s) + margin. */
const STUCK_SENDING_MS = 6 * 60_000;
const UNANNOUNCED_MIN_AGE_MS = 2 * 60_000;

export interface MaintenanceResult {
  ran: boolean;
  recoveredSending: number;
  albumsFinalized: number;
  announced: number;
  purgedUpdates: number;
}

export async function runMaintenance(deps: Deps, opts: { throttleMs?: number } = {}): Promise<MaintenanceResult> {
  const result: MaintenanceResult = { ran: false, recoveredSending: 0, albumsFinalized: 0, announced: 0, purgedUpdates: 0 };
  const throttle = opts.throttleMs ?? 0;
  if (throttle > 0 && !(await claimThrottle("maintenance:last", throttle))) return result;
  result.ran = true;

  const step = async <T>(name: string, fn: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await fn();
    } catch (error) {
      logger.error("maintenance_step_failed", { step: name, error: redact(error) });
      return fallback;
    }
  };

  result.recoveredSending = await step("recover_stuck", () => recoverStuck(STUCK_SENDING_MS), 0);
  result.albumsFinalized = await step("albums", () => sweepAlbums(deps), 0);
  result.announced = await step("announce", () => announceUnsent(deps, UNANNOUNCED_MIN_AGE_MS), 0);
  result.purgedUpdates = await step("purge_updates", () => purgeOldUpdates(14), 0);

  if (result.recoveredSending) logger.warn("sending_recovered_to_failed", { count: result.recoveredSending });
  if (result.announced) logger.info("unannounced_posts_sent", { count: result.announced });
  return result;
}
