import { db } from "../db.ts";
import { getSettings, NOW } from "./store.ts";

/** Archives posted posts whose posted_at is at least `days` old. Archived posts are never deleted. */
export function archivePosted(days: number): number {
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
  return Number(
    db
      .prepare(`UPDATE studio_posts SET archived_at = ${NOW} WHERE status = 'posted' AND archived_at IS NULL AND posted_at < ?`)
      .run(cutoff).changes,
  );
}

/** Archives with the archiveDays setting. Called at startup and on each scheduler tick. */
export function archiveNow(): number {
  return archivePosted(getSettings().archiveDays);
}
