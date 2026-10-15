// Read side of Settings → Integrations (spec/pms-integration.md § Dashboard): each connection with
// its state and its projects or boards. Org admins only. Never a credential or a webhook secret:
// those are shown once, when made (integration-mutations.ts).
import "server-only";
import { pmsConnection, pmsContainer, projectContainer, task, teamRepo, user, workItem } from "@ambiently/db";
import { adapterFor } from "@ambiently/worker/integrations";
import { and, asc, eq, gte, inArray, ne, sql } from "drizzle-orm";
import { db } from "./db";
import { fakes, integrationDeps, oauthApps, oauthRedirectUri, webhookUrl } from "./integrations";
import { requireOrgAdmin } from "./settings-queries";
import { AccessError, type Viewer } from "./viewer";

export type IntegrationsSettings = Awaited<ReturnType<typeof integrations>>;

/** Each connection with its state, when it last heard from its tool, and its projects or boards. Never a credential. */
export async function integrations(v: Viewer) {
  requireOrgAdmin(v);
  const connections = await db
    .select({
      id: pmsConnection.id, tool: pmsConnection.tool, name: pmsConnection.name, tenantId: pmsConnection.tenantId, state: pmsConnection.state,
      lastError: pmsConnection.lastError, lastEventAt: pmsConnection.lastEventAt, createdAt: pmsConnection.createdAt, connectedBy: user.name,
      secretStored: sql<boolean>`${pmsConnection.webhookSecret} is not null`,
      settings: pmsConnection.settings,
      workItems: sql<number>`(select count(*)::int from ${workItem} where ${workItem.connectionId} = ${pmsConnection.id})`,
    })
    .from(pmsConnection)
    .leftJoin(user, eq(user.id, pmsConnection.connectedBy))
    .where(eq(pmsConnection.orgId, v.orgId))
    .orderBy(asc(pmsConnection.tool), asc(pmsConnection.createdAt));
  const containers = await db.select().from(pmsContainer).where(eq(pmsContainer.orgId, v.orgId)).orderBy(asc(pmsContainer.name));
  // Repositories with no project or board of a connection yet: what "create for existing repositories" would cover.
  const repos = (await db.select({ repo: teamRepo.repo }).from(teamRepo).where(eq(teamRepo.orgId, v.orgId))).map((r) => r.repo);
  const tied = await db.select({ repo: projectContainer.repo, connectionId: pmsContainer.connectionId }).from(projectContainer).innerJoin(pmsContainer, eq(pmsContainer.id, projectContainer.containerId)).where(eq(projectContainer.orgId, v.orgId));
  return connections.map((c) => ({
    ...c,
    lastEventAt: c.lastEventAt?.toISOString() ?? null,
    createdAt: c.createdAt.toISOString(),
    /** Where the tool's webhook posts: shown to admins, since Jira's admin webhook and GitHub's organization webhook are made by hand. */
    webhookUrl: webhookUrl(c.id),
    containers: containers.filter((k) => k.connectionId === c.id).map((k) => ({ id: k.id, externalId: k.externalId, key: k.key, name: k.name, state: k.state, mode: k.mode, statusField: k.statusField, assigneeField: k.assigneeField, linkField: k.linkField, webhooks: k.webhookIds.length > 0, createdForRepo: k.createdForRepo })),
    /** Repositories with no project or board of this connection, tied or made for them. */
    reposWithout: repos.filter((r) => !tied.some((t) => t.connectionId === c.id && t.repo === r) && !containers.some((k) => k.connectionId === c.id && k.createdForRepo === r)).length,
  }));
}

/** The projects or boards a connection's tool offers, for picking which to connect. Calls the tool. */
export async function offeredContainers(v: Viewer, connectionId: string) {
  requireOrgAdmin(v);
  const [c] = await db.select().from(pmsConnection).where(and(eq(pmsConnection.orgId, v.orgId), eq(pmsConnection.id, connectionId)));
  if (!c) throw new AccessError("Connection not found", 404);
  const adapter = await adapterFor(db, c, integrationDeps());
  const connected = new Set((await db.select({ externalId: pmsContainer.externalId }).from(pmsContainer).where(eq(pmsContainer.connectionId, c.id))).map((k) => k.externalId));
  return { connection: { id: c.id, tool: c.tool, name: c.name }, offered: (await adapter.listContainers()).map((k) => ({ ...k, connected: connected.has(k.externalId) })) };
}

/**
 * Which tools can be connected from this dashboard: those whose OAuth app .env configures (any,
 * with the fakes on), and the callback URL each app must have registered. Org admins only.
 */
export function connectableTools(v: Viewer): Record<"jira" | "monday", { ready: boolean; callback: string }> {
  requireOrgAdmin(v);
  const apps = oauthApps();
  const fake = !!fakes();
  return {
    jira: { ready: fake || !!apps.jira, callback: oauthRedirectUri("jira") },
    monday: { ready: fake || !!apps.monday, callback: oauthRedirectUri("monday") },
  };
}

/** The calls a pushed task costs on monday.com in a day: its create, which carries the first link, and about one refresh (spec: Budget; services/worker/test/budget.test.ts). */
const CALLS_PER_PUSHED_TASK = 2;

/**
 * What switching a project or board to push mode needs (spec: Choosing the mode): the tool's
 * requirements with Ambiently's suggestions, the repositories whose tasks it would take, and on
 * monday.com an estimate of the day's calls from the last 30 days of tasks. Org admins only.
 */
export async function pushOptions(v: Viewer, containerId: string, issueType?: string | null) {
  requireOrgAdmin(v);
  if (!/^[0-9a-f-]{36}$/i.test(containerId)) throw new AccessError("Project or board not found", 404);
  const [row] = await db
    .select({ k: pmsContainer, c: pmsConnection })
    .from(pmsContainer)
    .innerJoin(pmsConnection, eq(pmsConnection.id, pmsContainer.connectionId))
    .where(and(eq(pmsContainer.orgId, v.orgId), eq(pmsContainer.id, containerId)));
  if (!row) throw new AccessError("Project or board not found", 404);
  const { k, c } = row;
  const adapter = await adapterFor(db, c, integrationDeps());
  if (!adapter.pushRequirements) throw new AccessError("Push mode is for Jira projects and monday.com boards", 404);
  const requirements = await adapter.pushRequirements({ externalId: k.externalId, key: k.key, name: k.name, statusField: k.statusField, assigneeField: k.assigneeField, linkField: k.linkField }, issueType);
  const ties = await db.select({ repo: projectContainer.repo }).from(projectContainer).where(and(eq(projectContainer.containerId, k.id), eq(projectContainer.state, "active")));
  const repos = ties.map((t) => t.repo);
  const elsewhere = repos.length
    ? new Set((await db.select({ repo: projectContainer.repo }).from(projectContainer).where(and(eq(projectContainer.orgId, v.orgId), inArray(projectContainer.repo, repos), eq(projectContainer.pushTarget, true), ne(projectContainer.containerId, k.id)))).map((r) => r.repo))
    : new Set<string>();
  let estimate: { tasksPerDay: number; callsPerDay: number; cap: number } | null = null;
  if (c.tool === "monday") {
    const [{ n }] = repos.length
      ? await db.select({ n: sql<number>`count(*)::int` }).from(task).where(and(eq(task.orgId, v.orgId), eq(task.origin, "auto"), inArray(task.repo, repos), gte(task.lastActivityAt, new Date(Date.now() - 30 * 24 * 60 * 60_000))))
      : [{ n: 0 }];
    const tasksPerDay = n / 30;
    estimate = { tasksPerDay, callsPerDay: Math.ceil(tasksPerDay * CALLS_PER_PUSHED_TASK), cap: adapter.budget().limit ?? 1000 };
  }
  return {
    tool: c.tool,
    connection: c.name,
    container: { id: k.id, name: k.name, key: k.key, mode: k.mode, hasStatusColumn: !!k.statusField },
    requirements,
    ties: repos.map((repo) => ({ repo, targetElsewhere: elsewhere.has(repo) })),
    estimate,
  };
}
