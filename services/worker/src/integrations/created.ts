// A project or board for each repository (spec/pms-integration.md § Projects and boards for each
// repository; decided Oct 15, 2026): with the setting on, a connection gives every repository mapped
// since (or every repository, once asked) a team-managed Kanban project on Jira, or a board on
// monday.com, in push mode, tied to the repository as its push target, the way Ambiently gives each
// repository a board of its own. Runs as a sweep in the worker, never inside `processCall`.
import { auditLog, org, pmsConnection, pmsContainer, projectContainer, team, teamRepo, type Db } from "@ambiently/db";
import { and, eq, gte, inArray, isNotNull, sql } from "drizzle-orm";
import { ToolError, type Adapter } from "./adapter";
import { callTool, LIVE_STATES } from "./connections";
import type { ContainerRow, IntegrationDeps } from "./deps";
import { repoName } from "./keys";
import { adapterFor } from "./registry";
import { registerConnectionWebhooks } from "./webhooks";

/** After a create the tool refused (no admin rights, a scope), a repository is not tried again for this long; after another failure, this long. */
const REFUSED_RETRY_MS = 60 * 60_000;
const FAILED_RETRY_MS = 10 * 60_000;
/** Per process: repositories whose last attempt failed, and when they may be tried again. */
const retryAt = new Map<string, number>();

/** Tests: forget the backoff. */
export function resetCreatedState(): void {
  retryAt.clear();
}

export interface CreatedResult {
  created: number;
  failed: number;
}

/**
 * Gives each repository that should have one its project or board. A repository already tied to a
 * container of the connection (in any state), or one Ambiently made a container for before, is left
 * alone: an admin who untied or removed it decided. A few per connection and sweep, so a backfill
 * over many repositories does not spend a tool's budget at once, and none while the tool's budget
 * for the day is under half: a monday.com board with its columns and webhooks costs about a dozen
 * of a Standard account's 1,000 calls.
 */
export async function sweepCreatedContainers(db: Db, deps: IntegrationDeps, now = new Date(), limit = 3): Promise<CreatedResult> {
  const result: CreatedResult = { created: 0, failed: 0 };
  const connections = await db
    .select({ c: pmsConnection })
    .from(pmsConnection)
    .innerJoin(org, eq(org.id, pmsConnection.orgId))
    .where(and(inArray(pmsConnection.state, LIVE_STATES), inArray(pmsConnection.tool, ["jira", "monday"]), eq(org.killSwitch, false), sql`${pmsConnection.settings} ? 'createProjects'`));
  for (const { c } of connections) {
    const setting = c.settings.createProjects!;
    const repos = await db
      .select({ repo: teamRepo.repo })
      .from(teamRepo)
      .where(and(eq(teamRepo.orgId, c.orgId), setting.includeExisting ? undefined : gte(teamRepo.createdAt, new Date(setting.since))));
    if (!repos.length) continue;
    const handled = new Set([
      ...(await db.select({ repo: projectContainer.repo }).from(projectContainer).innerJoin(pmsContainer, eq(pmsContainer.id, projectContainer.containerId)).where(eq(pmsContainer.connectionId, c.id))).map((r) => r.repo),
      ...(await db.select({ repo: pmsContainer.createdForRepo }).from(pmsContainer).where(and(eq(pmsContainer.connectionId, c.id), isNotNull(pmsContainer.createdForRepo)))).map((r) => r.repo!),
    ]);
    const todo = repos.map((r) => r.repo).filter((r) => !handled.has(r) && (retryAt.get(`${c.id}:${r}`) ?? 0) <= now.getTime()).slice(0, limit);
    if (!todo.length) continue;
    let adapter: Adapter;
    try {
      adapter = await adapterFor(db, c, deps);
    } catch (err) {
      console.error(`[integrations] ${c.tool} ${c.name}:`, err instanceof Error ? err.message : err);
      continue;
    }
    if (!adapter.ensureContainerFor) continue;
    const fresh: ContainerRow[] = [];
    for (const repo of todo) {
      const budget = adapter.budget();
      if (budget.limit !== null && budget.remaining !== null && budget.remaining < budget.limit / 2) break;
      try {
        const k = await createFor(db, adapter, c, repo, now);
        if (k) {
          fresh.push(k);
          result.created++;
        }
      } catch (err) {
        result.failed++;
        retryAt.set(`${c.id}:${repo}`, now.getTime() + (err instanceof ToolError && err.failure === "refused" ? REFUSED_RETRY_MS : FAILED_RETRY_MS));
        if (retryAt.size > 10_000) retryAt.clear();
        console.error(`[integrations] creating a ${c.tool} ${c.tool === "jira" ? "project" : "board"} for ${repo}:`, err instanceof Error ? err.message : err);
      }
    }
    if (fresh.length) {
      await registerConnectionWebhooks(db, deps, c, fresh).catch((err: unknown) => console.error(`[integrations] registering ${c.tool} webhooks:`, err instanceof Error ? err.message : err));
    }
  }
  return result;
}

/** One repository's container, under a lock so that two workers never make two. */
async function createFor(db: Db, adapter: Adapter, c: typeof pmsConnection.$inferSelect, repo: string, now: Date): Promise<ContainerRow | null> {
  return db.transaction(async (tx) => {
    const [{ locked }] = (await tx.execute(sql`select pg_try_advisory_xact_lock(hashtextextended(${`ambiently:create:${c.id}:${repo}`}, 0)) as locked`)) as unknown as { locked: boolean }[];
    if (!locked) return null;
    const [tied] = await tx.select({ id: projectContainer.id }).from(projectContainer).innerJoin(pmsContainer, eq(pmsContainer.id, projectContainer.containerId)).where(and(eq(pmsContainer.connectionId, c.id), eq(projectContainer.repo, repo))).limit(1);
    const [made] = await tx.select({ id: pmsContainer.id }).from(pmsContainer).where(and(eq(pmsContainer.connectionId, c.id), eq(pmsContainer.createdForRepo, repo))).limit(1);
    if (tied || made) return null;
    // Every board prefix in Ambiently, and every key of a connected Jira project: a new key takes none of them.
    const avoidKeys = new Set([
      ...(await tx.select({ p: team.keyPrefix }).from(team).where(eq(team.orgId, c.orgId))).map((r) => r.p),
      ...(await tx.select({ k: pmsContainer.key }).from(pmsContainer).innerJoin(pmsConnection, eq(pmsConnection.id, pmsContainer.connectionId)).where(and(eq(pmsContainer.orgId, c.orgId), eq(pmsConnection.tool, "jira"), isNotNull(pmsContainer.key)))).map((r) => r.k!),
    ]);
    const r = await callTool(db, c, () => adapter.ensureContainerFor!(repo, { name: repoName(repo), avoidKeys }));
    const mode = r.pushSettings ? ("push" as const) : ("pull" as const);
    const values = {
      key: r.container.key, name: r.container.name, statusField: r.container.statusField ?? null, assigneeField: r.container.assigneeField ?? null, linkField: r.container.linkField ?? null,
      mode, pushSettings: r.pushSettings ? { ...r.pushSettings, since: now.toISOString() } : {}, createdForRepo: repo,
    };
    const [k] = await tx
      .insert(pmsContainer)
      .values({ orgId: c.orgId, connectionId: c.id, externalId: r.container.externalId, ...values })
      .onConflictDoUpdate({ target: [pmsContainer.connectionId, pmsContainer.externalId], set: values })
      .returning();
    // The repository's push target, unless it already pushes elsewhere.
    const [target] = await tx.select({ id: projectContainer.id }).from(projectContainer).where(and(eq(projectContainer.orgId, c.orgId), eq(projectContainer.repo, repo), eq(projectContainer.pushTarget, true))).limit(1);
    await tx
      .insert(projectContainer)
      .values({ orgId: c.orgId, repo, containerId: k.id, source: "created", state: "active", pushTarget: mode === "push" && !target })
      .onConflictDoUpdate({ target: [projectContainer.orgId, projectContainer.repo, projectContainer.containerId], set: { state: "active" } });
    await tx.insert(auditLog).values({
      orgId: c.orgId, actorId: null, action: r.created ? "integration.container.created" : "integration.container.found",
      target: `${c.tool}:${k.key ? `${k.key} ` : ""}${k.name}`, details: { repo, connectionId: c.id, mode },
    });
    return k;
  });
}
