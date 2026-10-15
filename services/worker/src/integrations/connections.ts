// Connections to tools and their lifecycle (spec/pms-integration.md § Connection lifecycle):
// sealing credentials, what a failing credential does, polling as the backstop for webhooks, the
// backfill after connecting, and disconnecting.
import { org, pmsConnection, pmsContainer, task, taskEvent, taskWorkItem, workItem, type Db, type PmsTool, type Tx } from "@ambiently/db";
import { and, eq, gte, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { metrics, reportBudget } from "../metrics";
import { ToolError, type Adapter } from "./adapter";
import { enqueueEvents } from "./events";
import type { IntegrationDeps } from "./deps";
import { adapterFor } from "./registry";

export type { ConnectionRow, ContainerRow } from "./deps";
import type { ConnectionRow, ContainerRow } from "./deps";

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long after connecting the association step looks back over the org's tasks. */
export const BACKFILL_DAYS = 30;

/** Connections whose tool can be called: not failing, paused, suspended or gone. */
export const LIVE_STATES: ConnectionRow["state"][] = ["connected", "waiting_for_webhook"];

export async function liveConnections(db: Tx, orgId?: string): Promise<ConnectionRow[]> {
  return db
    .select()
    .from(pmsConnection)
    .where(and(inArray(pmsConnection.state, LIVE_STATES), orgId ? eq(pmsConnection.orgId, orgId) : undefined));
}

/**
 * The first 401 or 403 puts the connection in `credential_failed`: syncing stops with no retry
 * storm, the status row turns red and org admins see it. Links stay as they are.
 */
export async function credentialFailed(db: Tx, connectionId: string, error: string): Promise<void> {
  await db
    .update(pmsConnection)
    .set({ state: "credential_failed", lastError: error.slice(0, 500) })
    .where(and(eq(pmsConnection.id, connectionId), inArray(pmsConnection.state, LIVE_STATES)));
}

/**
 * A working credential again: the connection resumes, and every work item with linked tasks gets
 * its link checked, since writes that failed while the credential was bad were not retried.
 */
export async function resumeConnection(db: Tx, connectionId: string, now = new Date()): Promise<void> {
  await db.update(pmsConnection).set({ state: "connected", lastError: null }).where(eq(pmsConnection.id, connectionId));
  await db
    .update(workItem)
    .set({ linkDueAt: now })
    .where(and(eq(workItem.connectionId, connectionId), sql`exists (select 1 from ${taskWorkItem} where ${taskWorkItem.workItemId} = ${workItem.id} and ${taskWorkItem.state} = 'linked')`));
}

/**
 * Runs one call against a tool, counting it and acting on how it failed: a credential failure
 * stops the connection, anything else is the caller's to retry or not.
 */
export async function callTool<T>(db: Tx, c: ConnectionRow, op: () => Promise<T>): Promise<T> {
  try {
    const out = await op();
    metrics.pmsRequests.inc(1, { tool: c.tool, outcome: "ok" });
    return out;
  } catch (err) {
    const failure = err instanceof ToolError ? err.failure : "error";
    metrics.pmsRequests.inc(1, { tool: c.tool, outcome: failure === "auth" ? "auth_failed" : failure === "rate_limited" || failure === "budget" ? "rate_limited" : "error" });
    if (failure === "auth") await credentialFailed(db, c.id, err instanceof Error ? err.message : String(err));
    throw err;
  }
}

/**
 * Extends the life of the webhooks Ambiently's apps registered (Jira's expire 30 days after they were
 * made or last refreshed). Run daily by the worker; a tool without expiring webhooks is skipped.
 */
export async function refreshToolWebhooks(db: Db, deps: IntegrationDeps): Promise<number> {
  let refreshed = 0;
  for (const c of await liveConnections(db)) {
    const containers = (await db.select().from(pmsContainer).where(eq(pmsContainer.connectionId, c.id))).filter((k) => k.webhookIds.length);
    if (!containers.length) continue;
    try {
      const adapter = await adapterFor(db, c, deps);
      if (!adapter.refreshWebhooks) continue;
      await callTool(db, c, () => adapter.refreshWebhooks!(containerRefs(containers)));
      refreshed++;
    } catch (err) {
      console.error(`[integrations] refreshing ${c.tool} ${c.name}'s webhooks:`, err instanceof Error ? err.message : err);
    }
  }
  return refreshed;
}

/** After connecting (or reconnecting), recent tasks get their links: the association step looks at the last 30 days. */
export async function scheduleBackfill(db: Tx, orgId: string, now = new Date(), days = BACKFILL_DAYS): Promise<number> {
  const rows = await db
    .update(task)
    .set({ associationDueAt: now })
    .where(and(eq(task.orgId, orgId), isNull(task.archivedAt), gte(task.lastActivityAt, new Date(now.getTime() - days * DAY_MS)), eq(task.origin, "auto")))
    .returning({ id: task.id });
  return rows.length;
}

/**
 * Polling, the backstop for webhooks: each live connection is asked what changed since its cursor,
 * and the changes go through the same table as deliveries, marked as polled.
 */
export async function pollConnections(db: Db, deps: IntegrationDeps, now = new Date()): Promise<number> {
  const paused = new Set((await db.select({ id: org.id }).from(org).where(eq(org.killSwitch, true))).map((o) => o.id));
  let found = 0;
  for (const c of await liveConnections(db)) {
    // The kill switch: no tool is called. Polling catches up once it is off.
    if (paused.has(c.orgId)) continue;
    const containers = await db.select().from(pmsContainer).where(and(eq(pmsContainer.connectionId, c.id), eq(pmsContainer.state, "ok")));
    if (!containers.length) continue;
    let adapter: Adapter;
    try {
      adapter = await adapterFor(db, c, deps);
      const { events, cursor } = await callTool(db, c, () => adapter.changesSince(c.pollCursor, containers.map((k) => ({ externalId: k.externalId, key: k.key, name: k.name, statusField: k.statusField, assigneeField: k.assigneeField, linkField: k.linkField }))));
      found += await db.transaction(async (tx) => {
        const n = await enqueueEvents(tx, c, events, "poll", now);
        await tx.update(pmsConnection).set({ pollCursor: cursor }).where(eq(pmsConnection.id, c.id));
        return n;
      });
      reportBudget(c.tool, adapter.budget());
    } catch (err) {
      console.error(`[integrations] polling ${c.tool} ${c.name}:`, err instanceof Error ? err.message : err);
    }
  }
  return found;
}

export interface DisconnectResult {
  /** Links in the tool removed, and those that could not be. */
  linksRemoved: number;
  linksFailed: number;
  tasksAffected: number;
}

/**
 * Disconnects a whole connection: syncing stops, Ambiently's webhooks go, what it wrote in the tool
 * goes when asked, and every association is recorded as removed in its task's activity log before
 * the connection's rows are deleted. Tasks are untouched.
 */
export async function disconnect(db: Db, deps: IntegrationDeps, o: { connectionId: string; removeWritten: boolean; actorId: string | null }, now = new Date()): Promise<DisconnectResult> {
  const [c] = await db.select().from(pmsConnection).where(eq(pmsConnection.id, o.connectionId));
  if (!c) throw new Error("no such connection");
  const result: DisconnectResult = { linksRemoved: 0, linksFailed: 0, tasksAffected: 0 };
  const containers = await db.select().from(pmsContainer).where(eq(pmsContainer.connectionId, c.id));
  let adapter: Adapter | null = null;
  try {
    adapter = await adapterFor(db, c, deps);
  } catch (err) {
    console.error(`[integrations] disconnecting ${c.tool} ${c.name} without reaching it:`, err instanceof Error ? err.message : err);
  }
  if (adapter) {
    const a = adapter;
    await a.removeWebhooks(containerRefs(containers)).catch(() => undefined);
    if (o.removeWritten) {
      const written = await db.select().from(workItem).where(and(eq(workItem.connectionId, c.id), isNotNull(workItem.lastWrite)));
      for (const w of written) {
        const k = containers.find((x) => x.id === w.containerId);
        try {
          await a.clearLink({ externalId: w.externalId, containerExternalId: k?.externalId ?? "", linkField: k?.linkField, ambientlyId: w.id });
          result.linksRemoved++;
        } catch {
          result.linksFailed++;
        }
      }
    }
  }
  await db.transaction(async (tx) => {
    const linked = await tx
      .select({ taskId: taskWorkItem.taskId, orgId: taskWorkItem.orgId, reference: workItem.reference })
      .from(taskWorkItem)
      .innerJoin(workItem, eq(workItem.id, taskWorkItem.workItemId))
      .where(and(eq(workItem.connectionId, c.id), eq(taskWorkItem.state, "linked")));
    if (linked.length) {
      await tx.insert(taskEvent).values(linked.map((l) => ({ orgId: l.orgId, taskId: l.taskId, kind: "unlink" as const, field: "work_item", from: l.reference, to: null, source: "user" as const, actorId: o.actorId, at: now })));
    }
    result.tasksAffected = new Set(linked.map((l) => l.taskId)).size;
    // Containers, events, ties, work items and associations go with the connection.
    await tx.delete(pmsConnection).where(eq(pmsConnection.id, c.id));
  });
  return result;
}

/** A connection's containers as the adapter wants them. */
export function containerRefs(rows: ContainerRow[]) {
  return rows.map((k) => ({ externalId: k.externalId, key: k.key, name: k.name, statusField: k.statusField, assigneeField: k.assigneeField, linkField: k.linkField, webhookIds: k.webhookIds }));
}

export type { PmsTool };
