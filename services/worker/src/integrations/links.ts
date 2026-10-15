// Ambiently's one link on each work item, refreshed on a debounce (spec/pms-integration.md § What
// Ambiently writes to Jira, § How an association gets made). Never from `rollupTask`: a task's
// totals change on every call, and the tool hears about it a few minutes later at most once.
import { org, pmsConnection, pmsContainer, workItem, type Db } from "@ambiently/db";
import { and, asc, eq, isNotNull, lte, sql } from "drizzle-orm";
import { metrics } from "../metrics";
import { ToolError } from "./adapter";
import { LINK_DEBOUNCE_MS, workItemTotals } from "./associations";
import { callTool } from "./connections";
import type { IntegrationDeps } from "./deps";
import { adapterFor } from "./registry";

/**
 * How long a sweep holds an item, so another worker does not write the same link. Always longer than
 * the debounce, so a change made during the write lands before the claim (scheduleLinkWrite).
 */
const CLAIM_MS = Math.max(5 * 60_000, LINK_DEBOUNCE_MS + 60_000);
/** Where a work item's page is: what the link points at. */
export const workItemUrl = (dashboardUrl: string, workItemId: string) => `${dashboardUrl}/work-items/${workItemId}`;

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
  const target = { externalId: w.externalId, containerExternalId: k.externalId, linkField: k.linkField, statusField: k.statusField, assigneeField: k.assigneeField };
  const adapter = await adapterFor(db, c, deps);
  if (totals.tasks === 0) {
    // No task left: the link goes, if one was ever written.
    if (w.lastWrite) {
      await callTool(db, c, () => adapter.clearLink(target));
      await db.update(workItem).set({ lastWrite: null, lastWrittenAt: now }).where(eq(workItem.id, workItemId));
      await release();
      metrics.linkWrites.inc(1, { tool: c.tool, outcome: "cleared" });
      return "cleared";
    }
    await release();
    return "nothing";
  }
  const write = { tasks: totals.tasks, tokens: totals.tokens, cost: totals.cost };
  if (w.lastWrite && w.lastWrite.tasks === write.tasks && w.lastWrite.tokens === write.tokens && Math.abs(w.lastWrite.cost - write.cost) < 1e-9) {
    await release();
    return "nothing";
  }
  await callTool(db, c, () => adapter.writeLink(target, { ...write, url: workItemUrl(deps.dashboardUrl, workItemId) }));
  await db.update(workItem).set({ lastWrite: { ...w.lastWrite, ...write }, lastWrittenAt: now }).where(eq(workItem.id, workItemId));
  await release();
  metrics.linkWrites.inc(1, { tool: c.tool, outcome: "ok" });
  metrics.pmsBudget.set(adapter.budget().remaining ?? -1, { tool: c.tool });
  return "written";
}
