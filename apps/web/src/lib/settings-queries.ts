// Read side of Settings (spec § Dashboard experience, Settings; § Orgs, teams and access control).
// Like lib/queries.ts, every function takes the viewer and returns only what they may administer.
import "server-only";
import { auditLog, call, membership, pmsConnection, pmsContainer, projectContainer, session, task, team, teamRepo, user } from "@ambiently/db";
import { isMappable } from "@ambiently/worker/attribution";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "./db";
import { AccessError, adminTeams, isOrgAdmin, isTeamAdmin, type Viewer } from "./viewer";

export function requireOrgAdmin(v: Viewer): void {
  if (!isOrgAdmin(v)) throw new AccessError("Only an org admin can do that");
}

/** The team a settings page is about, if the viewer administers it. Same answer for "no such team" and "not yours". */
export async function adminTeam(v: Viewer, prefixOrId: string) {
  const wanted = adminTeams(v).find((t) => t.id === prefixOrId || t.keyPrefix === prefixOrId.toUpperCase());
  if (!wanted) throw new AccessError("Team not found", 404);
  const [row] = await db.select().from(team).where(and(eq(team.orgId, v.orgId), eq(team.id, wanted.id)));
  if (!row) throw new AccessError("Team not found", 404);
  return row;
}

export async function settingsTeams(v: Viewer) {
  const ids = adminTeams(v).map((t) => t.id);
  if (!ids.length) return [];
  return db
    .select({
      id: team.id,
      name: team.name,
      keyPrefix: team.keyPrefix,
      members: sql<number>`(select count(*)::int from ${membership} where ${membership.teamId} = ${team.id})`,
      repos: sql<number>`(select count(*)::int from ${teamRepo} where ${teamRepo.teamId} = ${team.id})`,
    })
    .from(team)
    .where(and(eq(team.orgId, v.orgId), inArray(team.id, ids)))
    .orderBy(asc(team.name));
}

export type TeamSettings = Awaited<ReturnType<typeof teamSettings>>;

export async function teamSettings(v: Viewer, prefix: string) {
  const t = await adminTeam(v, prefix);
  const [members, people, repos, seen] = await Promise.all([
    db
      .select({ userId: user.id, name: user.name, email: user.email, role: membership.role, disabled: sql<boolean>`${user.disabledAt} is not null` })
      .from(membership)
      .innerJoin(user, eq(user.id, membership.userId))
      .where(eq(membership.teamId, t.id))
      .orderBy(asc(user.name)),
    db.select({ id: user.id, name: user.name, email: user.email }).from(user).where(and(eq(user.orgId, v.orgId), isNull(user.disabledAt))).orderBy(asc(user.name)),
    db.select({ repo: teamRepo.repo }).from(teamRepo).where(eq(teamRepo.teamId, t.id)).orderBy(asc(teamRepo.repo)),
    // Repositories this team's work has happened in, to suggest for the map.
    db.selectDistinct({ repo: task.repo }).from(task).where(and(eq(task.teamId, t.id), sql`${task.repo} like '%/%'`)),
  ]);
  const mapped = new Set((await db.select({ repo: teamRepo.repo }).from(teamRepo).where(eq(teamRepo.orgId, v.orgId))).map((r) => r.repo));
  const inTeam = new Set(members.map((m) => m.userId));
  // Each repository's ties to Jira projects, monday.com boards and GitHub repositories (spec/pms-integration.md § Tying a repository).
  const ties = repos.length
    ? await db
        .select({ id: projectContainer.id, repo: projectContainer.repo, containerId: projectContainer.containerId, source: projectContainer.source, state: projectContainer.state, pushTarget: projectContainer.pushTarget, mode: pmsContainer.mode, name: pmsContainer.name, key: pmsContainer.key, tool: pmsConnection.tool })
        .from(projectContainer)
        .innerJoin(pmsContainer, eq(pmsContainer.id, projectContainer.containerId))
        .innerJoin(pmsConnection, eq(pmsConnection.id, pmsContainer.connectionId))
        .where(and(eq(projectContainer.orgId, v.orgId), inArray(projectContainer.repo, repos.map((r) => r.repo))))
        .orderBy(asc(projectContainer.repo), desc(projectContainer.state), asc(pmsContainer.name))
    : [];
  const containers = await db
    .select({ id: pmsContainer.id, name: pmsContainer.name, key: pmsContainer.key, tool: pmsConnection.tool })
    .from(pmsContainer)
    .innerJoin(pmsConnection, eq(pmsConnection.id, pmsContainer.connectionId))
    .where(and(eq(pmsContainer.orgId, v.orgId), eq(pmsContainer.state, "ok")))
    .orderBy(asc(pmsConnection.tool), asc(pmsContainer.name));
  return {
    ties: repos.map((r) => ({ repo: r.repo, containers: ties.filter((x) => x.repo === r.repo) })),
    /** Every connected project, board and repository a tie can be made to. */
    containers,
    id: t.id,
    name: t.name,
    keyPrefix: t.keyPrefix,
    litellmTeamId: t.litellmTeamId,
    promptVisibility: t.promptVisibility,
    rules: t.autoStatusRules,
    members,
    /** People in the org who could be added. */
    candidates: people.filter((p) => !inTeam.has(p.id)),
    repos: repos.map((r) => r.repo),
    suggestedRepos: seen.flatMap((r) => (r.repo && !mapped.has(r.repo) ? [r.repo] : [])).sort(),
  };
}

export async function people(v: Viewer) {
  requireOrgAdmin(v);
  const [users, memberships, teams] = await Promise.all([
    db.select().from(user).where(eq(user.orgId, v.orgId)).orderBy(asc(user.name)),
    db.select().from(membership).where(eq(membership.orgId, v.orgId)),
    db.select({ id: team.id, name: team.name, keyPrefix: team.keyPrefix }).from(team).where(eq(team.orgId, v.orgId)).orderBy(asc(team.name)),
  ]);
  const prefix = new Map(teams.map((t) => [t.id, t.keyPrefix]));
  return {
    teams,
    people: users.map((u) => ({
      id: u.id,
      name: u.name,
      email: u.email,
      orgRole: u.orgRole,
      litellmUserId: u.litellmUserId,
      defaultTeamId: u.defaultTeamId,
      disabled: u.disabledAt !== null,
      teams: memberships.filter((m) => m.userId === u.id).map((m) => `${prefix.get(m.teamId) ?? "?"} ${m.role}`).sort(),
    })),
  };
}

/**
 * Activity with no person behind it, grouped by who it claimed to be. An org admin sees all of it;
 * a team admin sees what landed on a team they administer.
 */
export async function unattributedGroups(v: Viewer) {
  const teams = adminTeams(v);
  if (!teams.length && !isOrgAdmin(v)) throw new AccessError("Team not found", 404);
  const scope = isOrgAdmin(v) ? undefined : inArray(call.teamId, teams.map((t) => t.id));
  const groups = await db
    .select({
      accountProvider: call.accountProvider,
      providerAccountId: call.providerAccountId,
      litellmUserId: call.litellmUserId,
      keyHash: call.keyHash,
      teamId: call.teamId,
      calls: sql<number>`count(*)::int`,
      sessions: sql<number>`count(distinct ${call.sessionId})::int`,
      cost: sql<number>`sum(${call.estimatedCost})::float8`,
      firstAt: sql<string>`min(${call.startedAt})`,
      lastAt: sql<string>`max(${call.startedAt})`,
      harnesses: sql<string[]>`coalesce(array_agg(distinct ${session.harness}) filter (where ${session.harness} is not null), '{}')`,
      repos: sql<string[]>`coalesce(array_agg(distinct ${session.repo}) filter (where ${session.repo} is not null), '{}')`,
    })
    .from(call)
    .leftJoin(session, eq(session.id, call.sessionId))
    .where(and(eq(call.orgId, v.orgId), isNull(call.userId), isNull(call.overhead), scope))
    // Plan users all send the org's one enrollment token, so the account comes first in telling them apart.
    .groupBy(call.accountProvider, call.providerAccountId, call.litellmUserId, call.keyHash, call.teamId)
    .orderBy(desc(sql`max(${call.startedAt})`))
    .limit(200);
  const assignable = await db.select({ id: user.id, name: user.name, email: user.email }).from(user).where(and(eq(user.orgId, v.orgId), isNull(user.disabledAt))).orderBy(asc(user.name));
  const names = new Map(v.teams.map((t) => [t.id, t.name]));
  return {
    groups: groups.map(({ accountProvider, providerAccountId, ...g }) => {
      const account = accountProvider && providerAccountId ? { provider: accountProvider, id: providerAccountId } : null;
      return { ...g, account, teamName: g.teamId ? (names.get(g.teamId) ?? null) : null, mappable: isMappable({ account, litellmUserId: g.litellmUserId, keyHash: g.keyHash }) };
    }),
    people: assignable,
    teams: teams.map((t) => ({ id: t.id, name: t.name })),
  };
}

export async function auditEntries(v: Viewer, limit = 200) {
  requireOrgAdmin(v);
  return db
    .select({ id: auditLog.id, at: auditLog.at, action: auditLog.action, target: auditLog.target, details: auditLog.details, actor: user.name })
    .from(auditLog)
    .leftJoin(user, eq(user.id, auditLog.actorId))
    .where(eq(auditLog.orgId, v.orgId))
    .orderBy(desc(auditLog.at))
    .limit(limit);
}

/** Whether the viewer may open the team's settings page at all (used for links). */
export const canAdminister = (v: Viewer, teamId: string) => isTeamAdmin(v, teamId);
