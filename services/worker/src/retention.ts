// Retention (spec § Privacy, security and retention). Raw payloads and the prompt text copied from
// them go after the org's payload retention; call metadata goes after its metadata retention.
// Titles, descriptions, signals and status history are derived data and stay with the task.
import { call, hookEvent, org, pmsEvent, signal, turn, type Db } from "@ambiently/db";
import { and, eq, inArray, isNotNull, lt, or, sql } from "drizzle-orm";
import type { PayloadVault } from "./payload-vault";

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * An org that stores no payloads still needs its prompts for a moment: the summarizer reads them
 * up to a few minutes after the turn. They are cleared once this much time has passed.
 */
const NO_STORAGE_GRACE_MS = 60 * 60 * 1000;
/** Staged bodies are removed as each call is processed; anything older than this was orphaned. */
const STAGING_DAYS = 2;

export interface RetentionStats {
  payloadObjects: number;
  stagedObjects: number;
  turnsCleared: number;
  callsDeleted: number;
  hookEvents: number;
  pmsEvents: number;
}

const day = (d: Date) => d.toISOString().slice(0, 10);

export async function sweepRetention(db: Db, vault: PayloadVault | null, now = new Date()): Promise<RetentionStats> {
  const stats: RetentionStats = { payloadObjects: 0, stagedObjects: 0, turnsCleared: 0, callsDeleted: 0, hookEvents: 0, pmsEvents: 0 };
  const orgs = await db.select({ id: org.id, payloadDays: org.payloadRetentionDays, metadataDays: org.metadataRetentionDays }).from(org);

  for (const o of orgs) {
    const payloadCutoff = new Date(now.getTime() - Math.max(0, o.payloadDays) * DAY_MS);
    if (vault) {
      // Objects are grouped by day, so a day goes once all of it is past the cutoff.
      stats.payloadObjects += await vault.purge(o.id, day(payloadCutoff));
      await db.update(call).set({ payloadPointer: null }).where(and(eq(call.orgId, o.id), isNotNull(call.payloadPointer), lt(call.startedAt, new Date(`${day(payloadCutoff)}T00:00:00Z`))));
    }

    // Prompt and reply text are raw-payload class data that happen to live in the database.
    const textCutoff = o.payloadDays > 0 ? payloadCutoff : new Date(now.getTime() - NO_STORAGE_GRACE_MS);
    const cleared = await db
      .update(turn)
      .set({ promptText: null, promptPointer: null, lastAssistantText: null })
      .where(and(eq(turn.orgId, o.id), lt(turn.startedAt, textCutoff), or(isNotNull(turn.promptText), isNotNull(turn.lastAssistantText), isNotNull(turn.promptPointer))))
      .returning({ id: turn.id });
    stats.turnsCleared += cleared.length;
    // Hook events hold the same kind of text. The worker deletes each as it handles it; these were never handled.
    const stale = await db.delete(hookEvent).where(and(eq(hookEvent.orgId, o.id), lt(hookEvent.receivedAt, textCutoff))).returning({ id: hookEvent.id });
    stats.hookEvents += stale.length;
    // Events from Jira, monday.com and GitHub hold those tools' text, and go the same way.
    const staleTool = await db.delete(pmsEvent).where(and(eq(pmsEvent.orgId, o.id), lt(pmsEvent.receivedAt, textCutoff))).returning({ id: pmsEvent.id });
    stats.pmsEvents += staleTool.length;

    // Call metadata. Task and contributor totals were rolled up when the calls arrived and are kept.
    const metadataCutoff = new Date(now.getTime() - o.metadataDays * DAY_MS);
    const old = db.select({ id: call.id }).from(call).where(and(eq(call.orgId, o.id), lt(call.startedAt, metadataCutoff)));
    await db.update(signal).set({ callId: null }).where(and(eq(signal.orgId, o.id), inArray(signal.callId, old)));
    const deleted = await db.delete(call).where(and(eq(call.orgId, o.id), lt(call.startedAt, metadataCutoff))).returning({ id: sql<string>`${call.id}` });
    stats.callsDeleted += deleted.length;
  }

  if (vault) stats.stagedObjects = await vault.purgeStaging(day(new Date(now.getTime() - STAGING_DAYS * DAY_MS)));
  return stats;
}
