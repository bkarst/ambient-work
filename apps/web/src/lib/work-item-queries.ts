// Reads about work items in Jira, monday.com and GitHub (spec/pms-integration.md § Dashboard): the
// page a tool's link leads to, a team's review list of automatic links, and the picker's search.
// Like lib/queries.ts, every function takes the viewer and returns only what they may see. The
// picker's search calls the tools themselves; nothing else here does.
import "server-only";
import { pmsConnection, pmsContainer, projectContainer, task, taskEvent, taskWorkItem, user, workItem } from "@ambiently/db";
import { adapterFor, containerRefs, liveConnections, type WorkItemRef } from "@ambiently/worker/integrations";
import { repoMatches } from "@ambiently/worker/repos";
import { and, desc, eq, gte, inArray, isNull, or, sql } from "drizzle-orm";
import { db } from "./db";
import { integrationDeps } from "./integrations";
import { explain, visibleTasks } from "./queries";
import { AccessError, canEditIn, isTeamAdmin, type Viewer } from "./viewer";

export type WorkItemPage = NonNullable<Awaited<ReturnType<typeof getWorkItem>>>;

/**
 * The page the link in the tool points at. Anyone who can see at least one of its tasks may see
 * it; private tasks count in the totals and are listed only to those who may see them.
 */
export async function getWorkItem(v: Viewer, id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const [row] = await db
    .select({ item: workItem, tool: pmsConnection.tool, connection: pmsConnection.name, container: pmsContainer.name, containerKey: pmsContainer.key })
    .from(workItem)
    .innerJoin(pmsConnection, eq(pmsConnection.id, workItem.connectionId))
    .innerJoin(pmsContainer, eq(pmsContainer.id, workItem.containerId))
    .where(and(eq(workItem.orgId, v.orgId), eq(workItem.id, id)));
  if (!row) return null;
  const linked = await db
    .select({ link: taskWorkItem, task, ownerName: user.name, linkedByName: sql<string | null>`(select name from app_user where id = ${taskWorkItem.linkedBy})` })
    .from(taskWorkItem)
    .innerJoin(task, eq(task.id, taskWorkItem.taskId))
    .leftJoin(user, eq(user.id, task.ownerId))
    .where(and(eq(taskWorkItem.workItemId, id), eq(taskWorkItem.state, "linked")))
    .orderBy(desc(task.lastActivityAt));
  const visible = await db.select({ id: task.id }).from(task).where(and(visibleTasks(v), inArray(task.id, linked.length ? linked.map((l) => l.task.id) : [""])));
  const canSee = new Set(visible.map((t) => t.id));
  if (!canSee.size) return null;
  const totals = linked.reduce((acc, l) => ({ tasks: acc.tasks + 1, tokens: acc.tokens + l.task.inputTokens + l.task.outputTokens + l.task.cacheReadTokens + l.task.cacheWriteTokens, cost: acc.cost + (l.task.reconciledCost ?? l.task.estimatedCost) }), { tasks: 0, tokens: 0, cost: 0 });
  const history = await db
    .select({ event: taskEvent, taskKey: task.key, actorName: user.name })
    .from(taskEvent)
    .innerJoin(task, eq(task.id, taskEvent.taskId))
    .leftJoin(user, eq(user.id, taskEvent.actorId))
    .where(and(eq(taskEvent.field, "work_item"), or(eq(taskEvent.to, row.item.reference), eq(taskEvent.from, row.item.reference)), inArray(taskEvent.taskId, [...canSee])))
    .orderBy(desc(taskEvent.at))
    .limit(50);
  const i = row.item;
  return {
    id: i.id,
    reference: i.reference,
    title: i.title,
    url: i.url,
    statusLabel: i.statusLabel,
    statusCategory: i.statusCategory,
    assignees: i.assignees,
    deleted: i.deletedAt !== null,
    tool: row.tool,
    connection: row.connection,
    container: row.containerKey ? `${row.container} (${row.containerKey})` : row.container,
    createdForTaskId: i.createdForTaskId,
    lockedFields: i.lockedFields,
    /** Whoever may edit one of its tasks may give a taken-over field back to Ambiently. */
    canUnlock: linked.some((l) => canSee.has(l.task.id) && canEditIn(v, l.task.teamId)),
    lastWrittenAt: i.lastWrittenAt?.toISOString() ?? null,
    totals,
    hidden: linked.length - canSee.size,
    tasks: linked
      .filter((l) => canSee.has(l.task.id))
      .map(({ link, task: t, ownerName, linkedByName }) => ({
        key: t.key, title: t.title, status: t.status, teamId: t.teamId, ownerName, cost: t.reconciledCost ?? t.estimatedCost,
        tokens: t.inputTokens + t.outputTokens + t.cacheReadTokens + t.cacheWriteTokens, lastActivityAt: t.lastActivityAt.toISOString(),
        how: explain(link.method, link.evidence, link.confidence, linkedByName, false)
      })),
    history: history.map(({ event: e, taskKey, actorName }) => ({ id: e.id, kind: e.kind, taskKey, from: e.from, to: e.to, source: e.source, actorName, at: e.at.toISOString() })),
  };
}

/** Automatic links from the last 7 days on a team's tasks, newest first, for a team admin to scan. */
export async function reviewLinks(v: Viewer, teamId: string) {
  if (!isTeamAdmin(v, teamId)) throw new AccessError("Team not found", 404);
  const rows = await db
    .select({ link: taskWorkItem, item: workItem, taskKey: task.key, taskTitle: task.title, ownerName: user.name })
    .from(taskWorkItem)
    .innerJoin(task, eq(task.id, taskWorkItem.taskId))
    .innerJoin(workItem, eq(workItem.id, taskWorkItem.workItemId))
    .leftJoin(user, eq(user.id, task.ownerId))
    .where(and(eq(task.teamId, teamId), eq(taskWorkItem.state, "linked"), isNull(taskWorkItem.linkedBy), gte(taskWorkItem.createdAt, new Date(Date.now() - 7 * 24 * 60 * 60 * 1000))))
    .orderBy(desc(taskWorkItem.createdAt))
    .limit(100);
  return rows.map(({ link, item, taskKey, taskTitle, ownerName }) => ({
    taskKey, taskTitle, ownerName, workItemId: item.id, reference: item.reference, itemTitle: item.title, url: item.url,
    how: explain(link.method, link.evidence, link.confidence, null, false), at: link.createdAt.toISOString(),
  }));
}

/**
 * Work items a person may link a task to, by reference or title: the repository's tied containers
 * first, then every connected one (spec: How an association gets made, 4). Calls the tools.
 */
export async function searchWorkItems(v: Viewer, key: string, query: string): Promise<(WorkItemRef & { workItemId: string | null; tool: string; container: string; tied: boolean })[]> {
  const [t] = await db.select().from(task).where(and(visibleTasks(v), eq(task.key, key.toUpperCase())));
  if (!t || !v.teams.some((x) => x.id === t.teamId)) throw new AccessError("Task not found", 404);
  const q = query.trim();
  if (!q) return [];
  const tied = t.repo
    ? new Set((await db.select({ id: projectContainer.containerId }).from(projectContainer).where(and(eq(projectContainer.orgId, v.orgId), eq(projectContainer.state, "active"), repoMatches(projectContainer.repo, t.repo)))).map((r) => r.id))
    : new Set<string>();
  const out: (WorkItemRef & { workItemId: string | null; tool: string; container: string; tied: boolean })[] = [];
  const deps = integrationDeps();
  for (const c of await liveConnections(db, v.orgId)) {
    const containers = await db.select().from(pmsContainer).where(and(eq(pmsContainer.connectionId, c.id), eq(pmsContainer.state, "ok")));
    if (!containers.length) continue;
    try {
      const adapter = await adapterFor(db, c, deps);
      const exact = await adapter.fetchWorkItems([q], containerRefs(containers));
      const found = exact.length ? exact : await adapter.searchWorkItems(q, containerRefs(containers));
      for (const item of found) {
        const k = containers.find((x) => x.externalId === item.containerExternalId);
        if (!k) continue;
        const [known] = await db.select({ id: workItem.id }).from(workItem).where(and(eq(workItem.connectionId, c.id), eq(workItem.externalId, item.externalId)));
        out.push({ ...item, workItemId: known?.id ?? null, tool: c.tool, container: k.name, tied: tied.has(k.id) });
      }
    } catch (err) {
      console.error(`[integrations] searching ${c.tool}:`, err instanceof Error ? err.message : err);
    }
  }
  return out.sort((a, b) => Number(b.tied) - Number(a.tied)).slice(0, 20);
}
