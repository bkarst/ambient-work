// Ambiently's one link on each work item, refreshed on a debounce (spec/pms-integration.md § What
// Ambiently writes to Jira, § How an association gets made). Never from `rollupTask`: a task's
// totals change on every call, and the tool hears about it a few minutes later at most once.
import { org, pmsConnection, pmsContainer, workItem, type Db, type WorkItemWrite } from "@ambiently/db";
import { and, asc, eq, isNotNull, lte, sql } from "drizzle-orm";
import { metrics, reportBudget } from "../metrics";
import { ToolError } from "./adapter";
import { LINK_DEBOUNCE_MS, workItemTotals } from "./associations";
import { callTool } from "./connections";
import type { IntegrationDeps } from "./deps";
import { pushChanges } from "./push";
import { adapterFor } from "./registry";
import { workItemUrl } from "./text";

export { workItemUrl };

/**
 * How long a sweep holds an item, so another worker does not write the same link. Always longer than
 * the debounce, so a change made during the write lands before the claim (scheduleLinkWrite).
 */
const CLAIM_MS = Math.max(5 * 60_000, LINK_DEBOUNCE_MS + 60_000);

export interface LinkWritesResult {
  written: number;
  cleared: number;
  failed: number;
}

/** Writes every link whose debounce has elapsed. Run on an interval by the worker. */
export async function sweepLinkWrites(db: Db, deps: IntegrationDeps, now = new Date(), limit = 50): Promise<LinkWritesResult> {
  const result: LinkWritesResult = { written: 0, cleared: 0, failed: 0 };
  const due = await db
    .select({ id: workItem.id })
    .from(workItem)
    .innerJoin(org, eq(org.id, workItem.orgId))
    .where(and(isNotNull(workItem.linkDueAt), lte(workItem.linkDueAt, now), eq(org.killSwitch, false)))
    .orderBy(asc(workItem.linkDueAt))
    .limit(limit);
  for (const { id } of due) {
    const [claimed] = await db
      .update(workItem)
      .set({ linkDueAt: new Date(now.getTime() + CLAIM_MS) })
      .where(and(eq(workItem.id, id), isNotNull(workItem.linkDueAt), lte(workItem.linkDueAt, now)))
      .returning({ claim: workItem.linkDueAt });
    if (!claimed?.claim) continue;
    try {
      const outcome = await writeLink(db, deps, id, now, claimed.claim);
      if (outcome === "written") result.written++;
      else if (outcome === "cleared") result.cleared++;
    } catch (err) {
      result.failed++;
      const retry = err instanceof ToolError && err.retryAfterMs ? err.retryAfterMs : CLAIM_MS;
      // A failing credential stops the connection (callTool); the item waits for a working one. Anything else is tried again later.
      if (err instanceof ToolError && err.failure === "auth") await db.update(workItem).set({ linkDueAt: null }).where(eq(workItem.id, id));
      else await db.update(workItem).set({ linkDueAt: new Date(now.getTime() + retry) }).where(eq(workItem.id, id));
      console.error(`[integrations] link write ${id}:`, err instanceof Error ? err.message : err);
    }
  }
  return result;
}

/**
 * Writes, refreshes or clears one work item's link, whatever its linked tasks now add up to.
 * @param claim the due time the sweep set when it took the item. The due time is cleared only if it
 *   still holds that claim: a change made during the write moved it, and the next sweep writes again.
 *   Without a claim (a direct call), the due time is cleared.
 */
export async function writeLink(db: Db, deps: IntegrationDeps, workItemId: string, now = new Date(), claim?: Date): Promise<"written" | "cleared" | "nothing"> {
  const release = () =>
    db.update(workItem).set({ linkDueAt: null }).where(and(eq(workItem.id, workItemId), claim ? eq(workItem.linkDueAt, claim) : undefined));
  const [w] = await db.select().from(workItem).where(eq(workItem.id, workItemId));
  if (!w) return "nothing";
  const [c] = await db.select().from(pmsConnection).where(eq(pmsConnection.id, w.connectionId));
  const [k] = await db.select().from(pmsContainer).where(eq(pmsContainer.id, w.containerId));
  if (!c || !k) return "nothing";
  if (c.state !== "connected" && c.state !== "waiting_for_webhook") {
    await release();
    return "nothing";
  }
  const totals = await workItemTotals(db, workItemId);
  const target = { externalId: w.externalId, containerExternalId: k.externalId, linkField: k.linkField, statusField: k.statusField, assigneeField: k.assigneeField, ambientlyId: w.id };
  const adapter = await adapterFor(db, c, deps);
  // An item push mode created also gets its changed title, description and status (push.ts).
  const push = await pushChanges(db, w, k, deps.dashboardUrl);
  const pushFields = push && (push.fields.title !== undefined || push.fields.description !== undefined || push.fields.status !== undefined) ? push.fields : null;
  if (totals.tasks === 0) {
    // No task left: the link goes, if one was ever written. What push mode wrote is still remembered.
    if (w.lastWrite && w.lastWrite.tasks > 0) {
      await callTool(db, c, () => adapter.clearLink(target));
      const { title, description, status, statusRefused } = w.lastWrite;
      await db.update(workItem).set({ lastWrite: w.createdForTaskId ? { tasks: 0, tokens: 0, cost: 0, title, description, status, statusRefused } : null, lastWrittenAt: now }).where(eq(workItem.id, workItemId));
      await release();
      metrics.linkWrites.inc(1, { tool: c.tool, outcome: "cleared" });
      return "cleared";
    }
    await release();
    return "nothing";
  }
  const write = { tasks: totals.tasks, tokens: totals.tokens, cost: totals.cost };
  // A pushed item's last write can hold its fields before any link was written (tasks 0): the first link is not a refresh.
  const linkWritten = !!w.lastWrite && w.lastWrite.tasks > 0;
  const totalsSame = linkWritten && w.lastWrite!.tasks === write.tasks && w.lastWrite!.tokens === write.tokens && Math.abs(w.lastWrite!.cost - write.cost) < 1e-9;
  if (totalsSame && !pushFields) {
    // Back at the status last written: a status refused meanwhile no longer matters, and may be tried again when it comes round.
    if (push && w.lastWrite?.statusRefused && push.desired.status === w.lastWrite.status) {
      const { statusRefused: _dropped, ...kept } = w.lastWrite;
      await db.update(workItem).set({ lastWrite: kept }).where(eq(workItem.id, workItemId));
    }
    await release();
    return "nothing";
  }
  // A refresh waits out the tool's spacing (monday.com's daily cap); a first write does not. Held
  // back only while it still holds the sweep's claim: a later change moved it, and the next sweep decides.
  const spacing = adapter.pacing?.().linkRefreshMs ?? 0;
  if (linkWritten && w.lastWrittenAt && now.getTime() - w.lastWrittenAt.getTime() < spacing) {
    await db
      .update(workItem)
      .set({ linkDueAt: new Date(w.lastWrittenAt.getTime() + spacing) })
      .where(and(eq(workItem.id, workItemId), claim ? eq(workItem.linkDueAt, claim) : undefined));
    return "nothing";
  }
  const link = { ...write, url: workItemUrl(deps.dashboardUrl, workItemId) };
  const next: WorkItemWrite = { ...(w.lastWrite ?? { tasks: 0, tokens: 0, cost: 0 }) };
  let linkDone = false;
  if (pushFields && adapter.updateWorkItem) {
    // Every changed field together, and on monday.com the link in the same call.
    const r = await callTool(db, c, () => adapter.updateWorkItem!({ ...target, pushSettings: k.pushSettings }, pushFields, totalsSame ? undefined : link));
    linkDone = r.linkWritten;
    if (pushFields.title !== undefined) {
      next.title = pushFields.title;
      metrics.itemWrites.inc(1, { tool: c.tool, kind: "title", outcome: "ok" });
    }
    if (pushFields.description !== undefined) {
      next.description = pushFields.description;
      metrics.itemWrites.inc(1, { tool: c.tool, kind: "description", outcome: "ok" });
    }
    if (pushFields.status !== undefined) {
      if (r.statusRefused) next.statusRefused = pushFields.status;
      else {
        next.status = pushFields.status;
        delete next.statusRefused;
      }
      metrics.itemWrites.inc(1, { tool: c.tool, kind: "status", outcome: r.statusRefused ? "refused" : "ok" });
    }
  }
  if (!totalsSame && !linkDone) await callTool(db, c, () => adapter.writeLink(target, link));
  if (push && push.desired.status === next.status) delete next.statusRefused;
  Object.assign(next, write);
  await db.update(workItem).set({ lastWrite: next, lastWrittenAt: now }).where(eq(workItem.id, workItemId));
  await release();
  if (!totalsSame) metrics.linkWrites.inc(1, { tool: c.tool, outcome: "ok" });
  reportBudget(c.tool, adapter.budget());
  return "written";
}
