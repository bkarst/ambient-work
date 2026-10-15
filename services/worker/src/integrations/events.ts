// Changes from the tools, applied to the reference copies (spec/pms-integration.md § Receiving
// changes and text from the tools). Deliveries and polled changes arrive in `pms_event`, already
// checked, normalized and masked; the worker handles each on its own, so one that fails does not
// hold up the rest, drops one that fails five times with a content-free note set aside, and deletes
// each once handled.
import { org, pmsConnection, pmsContainer, pmsEvent, workItem, type Db, type PmsEventOrigin, type PmsTool, type Tx } from "@ambiently/db";
import { and, asc, eq, gte, inArray, sql } from "drizzle-orm";
import { metrics, noteMissed } from "../metrics";
import { lockTakenFields } from "./push-locks";
import { redactDeep } from "../redact";
import { storable } from "../storable";
import type { NormalizedEvent } from "./adapter";
import type { ConnectionRow, IntegrationDeps } from "./deps";

export type { DroppedToolEvent } from "./deps";

export const MAX_ATTEMPTS = 5;
/** Titles are cut here before storage (spec: proposal). */
export const TITLE_LIMIT = 500;
/** How far apart a webhook's time and a poll's time for the same change may be. */
const SAME_CHANGE_MS = 2000;

/**
 * Text from a tool is treated like text from a harness: masked by the shared redaction rules, then
 * made storable. Titles are cut; descriptions and bodies never get this far.
 */
export function maskEvent(e: NormalizedEvent): NormalizedEvent {
  // Masked as plain JSON, so dates travel as strings and come back as dates.
  const plain = toJson(e);
  if (e.kind === "work_item_changed") (plain.item as { title: string }).title = e.item.title.slice(0, TITLE_LIMIT);
  return fromJson(storable(redactDeep(plain)) as Record<string, unknown>);
}

/** A delivery id for a polled change: the item and when it changed, so polling the same change twice stores it once. */
function polledId(e: NormalizedEvent): string {
  if (e.kind === "work_item_changed") return `poll:${e.containerExternalId}:${e.item.externalId}:${e.item.updatedAt?.toISOString() ?? "unknown"}`;
  if (e.kind === "work_item_deleted") return `poll:${e.containerExternalId}:${e.externalId}:deleted`;
  if (e.kind === "container_gone") return `poll:${e.containerExternalId}:gone`;
  return `poll:noop:${e.note}`;
}

/** Stores events for the worker. Returns how many were new. */
export async function enqueueEvents(tx: Tx, c: { id: string; orgId: string; tool: PmsTool }, events: NormalizedEvent[], origin: PmsEventOrigin, now: Date, deliveryId?: string): Promise<number> {
  const rows = events
    .filter((e) => e.kind !== "noop")
    .map((e, i) => {
      const masked = maskEvent(e);
      return {
        orgId: c.orgId, connectionId: c.id, kind: masked.kind, origin,
        deliveryId: deliveryId ? (events.length > 1 ? `${deliveryId}:${i}` : deliveryId) : polledId(masked),
        data: toJson(masked), receivedAt: now,
      };
    });
  if (!rows.length) return 0;
  const inserted = await tx.insert(pmsEvent).values(rows).onConflictDoNothing({ target: [pmsEvent.connectionId, pmsEvent.deliveryId] }).returning({ id: pmsEvent.id });
  metrics.pmsEvents.inc(inserted.length, { tool: c.tool, outcome: "stored" });
  if (inserted.length < rows.length) metrics.pmsEvents.inc(rows.length - inserted.length, { tool: c.tool, outcome: "duplicate" });
  return inserted.length;
}

const toJson = (e: NormalizedEvent): Record<string, unknown> => JSON.parse(JSON.stringify(e)) as Record<string, unknown>;
const fromJson = (d: Record<string, unknown>): NormalizedEvent => {
  const e = d as unknown as NormalizedEvent;
  if (e.kind === "work_item_changed" && typeof e.item.updatedAt === "string") e.item.updatedAt = new Date(e.item.updatedAt);
  return e;
};

export interface ToolEventsResult {
  handled: number;
  failed: number;
  dropped: number;
}

/** Handles waiting events, oldest first, each on its own. */
export async function processToolEvents(db: Db, deps: IntegrationDeps, now = new Date(), limit = 100): Promise<ToolEventsResult> {
  const result: ToolEventsResult = { handled: 0, failed: 0, dropped: 0 };
  const events = await db.select().from(pmsEvent).orderBy(asc(pmsEvent.receivedAt), asc(pmsEvent.id)).limit(limit);
  const ids = [...new Set(events.map((e) => e.connectionId))];
  const connections = new Map((ids.length ? await db.select().from(pmsConnection).where(inArray(pmsConnection.id, ids)) : []).map((c) => [c.id, c]));
  for (const e of events) {
    const c = connections.get(e.connectionId);
    try {
      await db.transaction(async (tx) => {
        // Another worker may have taken it.
        const gone = await tx.delete(pmsEvent).where(eq(pmsEvent.id, e.id)).returning({ id: pmsEvent.id });
        if (!gone.length || !c) return;
        const [o] = await tx.select({ killSwitch: org.killSwitch }).from(org).where(eq(org.id, e.orgId));
        // The kill switch: deliveries are dropped unread. Polling catches up once it is off.
        if (o?.killSwitch) {
          metrics.pmsEvents.inc(1, { tool: c.tool, outcome: "paused" });
          return;
        }
        await applyEvent(tx, c, fromJson(e.data), e.origin, now);
        metrics.pmsEvents.inc(1, { tool: c.tool, outcome: "handled" });
      });
      result.handled++;
    } catch (err) {
      result.failed++;
      const error = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      console.error(`[integrations] event ${e.id} (${e.kind}) failed:`, error);
      await db.update(pmsEvent).set({ attempts: sql`${pmsEvent.attempts} + 1` }).where(eq(pmsEvent.id, e.id));
      const dropped = await db.delete(pmsEvent).where(and(eq(pmsEvent.id, e.id), gte(pmsEvent.attempts, MAX_ATTEMPTS))).returning({ id: pmsEvent.id });
      if (dropped.length && c) {
        result.dropped++;
        metrics.pmsEvents.inc(1, { tool: c.tool, outcome: "set_aside" });
        await deps.setAside?.({ orgId: e.orgId, connectionId: c.id, tool: c.tool, kind: e.kind, error });
      }
    }
  }
  return result;
}

/** Marks a connection as hearing from its tool. The first webhook delivery ends "waiting for the webhook". */
export async function heardFrom(db: Tx, connectionId: string, viaWebhook: boolean, at: Date): Promise<void> {
  await db
    .update(pmsConnection)
    .set({ lastEventAt: at, ...(viaWebhook ? { state: sql`case when ${pmsConnection.state} = 'waiting_for_webhook' then 'connected' else ${pmsConnection.state} end` } : {}) })
    .where(eq(pmsConnection.id, connectionId));
}

/** One change, applied to the reference copy it concerns. */
export async function applyEvent(tx: Tx, c: ConnectionRow, e: NormalizedEvent, origin: PmsEventOrigin, now: Date): Promise<void> {
  if (e.kind === "noop") return;
  const [k] = await tx.select().from(pmsContainer).where(and(eq(pmsContainer.connectionId, c.id), eq(pmsContainer.externalId, e.containerExternalId)));
  if (!k) {
    // A project or board that is not connected: nothing to keep.
    metrics.pmsEvents.inc(1, { tool: c.tool, outcome: "ignored" });
    return;
  }
  await heardFrom(tx, c.id, origin === "webhook", now);
  if (e.kind === "container_gone") {
    await tx.update(pmsContainer).set({ state: "unreachable" }).where(eq(pmsContainer.id, k.id));
    return;
  }
  if (e.kind === "work_item_deleted") {
    await tx.update(workItem).set({ deletedAt: now, lastCheckedAt: now }).where(and(eq(workItem.containerId, k.id), eq(workItem.externalId, e.externalId)));
    return;
  }
  const [existing] = await tx
    .select({ id: workItem.id, updatedAt: workItem.externalUpdatedAt, createdForTaskId: workItem.createdForTaskId, lastWrite: workItem.lastWrite, lockedFields: workItem.lockedFields })
    .from(workItem)
    .where(and(eq(workItem.containerId, k.id), eq(workItem.externalId, e.item.externalId)));
  // A delivery older than the copy changes nothing and locks nothing: deliveries can arrive out of
  // order, and an item push mode created is reported as created (in To Do) after Ambiently recorded
  // it moved to its status, which would otherwise read as a person moving it back.
  if (origin === "webhook" && existing?.updatedAt && e.item.updatedAt && e.item.updatedAt < existing.updatedAt) {
    metrics.pmsEvents.inc(1, { tool: c.tool, outcome: "stale" });
    return;
  }
  // On an item push mode created, a field changed to something Ambiently neither wrote nor would write is a person's now.
  if (existing?.createdForTaskId) {
    const carried = (f: "title" | "status") => !e.present || e.present.includes(f);
    await lockTakenFields(tx, existing, c.tool, k.pushSettings, {
      ...(carried("title") ? { title: e.item.title } : {}),
      ...(carried("status") ? { statusLabel: e.item.statusLabel, statusCategory: e.item.statusCategory } : {}),
    });
  }
  if (e.present) {
    // A delivery that carried only some fields (a monday.com rename, one column) cannot make a copy,
    // and must not overwrite the fields it did not carry.
    if (!existing) {
      metrics.pmsEvents.inc(1, { tool: c.tool, outcome: "ignored" });
      return;
    }
    const patch: Partial<typeof workItem.$inferInsert> = { lastCheckedAt: now, ...(e.item.updatedAt ? { externalUpdatedAt: e.item.updatedAt } : {}) };
    if (e.present.includes("title")) patch.title = e.item.title.slice(0, TITLE_LIMIT);
    if (e.present.includes("status")) Object.assign(patch, { statusCategory: e.item.statusCategory, statusLabel: e.item.statusLabel });
    if (e.present.includes("assignees")) patch.assignees = e.item.assignees;
    await tx.update(workItem).set(patch).where(eq(workItem.id, existing.id));
    return;
  }
  // A polled change the copy already has came through a webhook; one it lacks is a change the webhook missed.
  // One within two seconds of the copy is applied but not counted as missed: monday.com reports an item's
  // update time in whole seconds and a webhook's trigger time in milliseconds, so the change a webhook
  // brought can look a moment newer when polled. Applying it again is harmless; dropping a real one is not.
  if (origin === "poll") {
    const known = existing && (!e.item.updatedAt || (existing.updatedAt && existing.updatedAt >= e.item.updatedAt));
    if (known) return;
    const sameChange = existing?.updatedAt && e.item.updatedAt && e.item.updatedAt.getTime() - existing.updatedAt.getTime() <= SAME_CHANGE_MS;
    if (!sameChange && c.state === "connected") {
      metrics.pmsEvents.inc(1, { tool: c.tool, outcome: "missed_by_webhook" });
      noteMissed(c.tool, now);
    }
  }
  await upsertWorkItem(tx, c, k.id, e.item, now);
}

/** Writes or refreshes a work item's reference copy. Only items Ambiently links to or suggests are kept, so the caller decides when. */
export async function upsertWorkItem(
  tx: Tx,
  c: { id: string; orgId: string },
  containerId: string,
  item: { externalId: string; reference: string; url: string; title: string; statusCategory: typeof workItem.$inferInsert.statusCategory; statusLabel: string | null; assignees: string[]; updatedAt: Date | null; deleted?: boolean },
  now: Date,
  /** The id a new row takes: push mode names it in the link it writes with the create. */
  id?: string,
): Promise<string> {
  const values = {
    reference: item.reference, url: item.url, title: item.title.slice(0, TITLE_LIMIT), statusCategory: item.statusCategory, statusLabel: item.statusLabel,
    assignees: item.assignees, externalUpdatedAt: item.updatedAt, deletedAt: item.deleted ? now : null, lastCheckedAt: now,
  };
  const [row] = await tx
    .insert(workItem)
    .values({ ...(id ? { id } : {}), orgId: c.orgId, connectionId: c.id, containerId, externalId: item.externalId, ...values })
    .onConflictDoUpdate({ target: [workItem.connectionId, workItem.externalId], set: values })
    .returning({ id: workItem.id });
  return row.id;
}
