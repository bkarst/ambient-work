// Who is looking, and what they may see (spec § Orgs, teams and access control).
import "server-only";
import { membership, team, user, type OrgRole, type TeamRole } from "@ambiently/db";
import { and, asc, eq, isNull } from "drizzle-orm";
import { cookies } from "next/headers";
import { cache } from "react";
import { db } from "./db";

export const DEV_USER_COOKIE = "aw_dev_user";

export interface ViewerTeam {
  id: string;
  name: string;
  keyPrefix: string;
  /** Null when the viewer sees the team through an org role rather than membership. */
  role: TeamRole | null;
  promptVisibility: "summaries" | "owner" | "team";
}

export interface Viewer {
  id: string;
  orgId: string;
  name: string;
  email: string;
  orgRole: OrgRole | null;
  /** Every team whose board the viewer may open. */
  teams: ViewerTeam[];
}

export class AccessError extends Error {
  constructor(message: string, readonly status: 401 | 403 | 404 = 403) {
    super(message);
  }
}

export function devAuthEnabled(): boolean {
  return (process.env.AUTH_MODE ?? "dev") === "dev" && process.env.NODE_ENV !== "production";
}

/** Whether a request's Host names this machine: localhost, a 127.x address or [::1], with any port. */
export function isLoopbackHost(host: string | null): boolean {
  return /^(localhost|127(\.\d{1,3}){3}|\[::1\])(:\d+)?$/i.test(host ?? "");
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function loadViewer(userId: string | undefined): Promise<Viewer | null> {
  const active = isNull(user.disabledAt);
  if (userId && !UUID.test(userId)) return null;
  const [u] = userId
    ? await db.select().from(user).where(and(eq(user.id, userId), active))
    : await db.select().from(user).where(active).orderBy(asc(user.createdAt)).limit(1);
  if (!u) return null;

  const teams = await db.select().from(team).where(eq(team.orgId, u.orgId)).orderBy(asc(team.name));
  const memberships = await db.select().from(membership).where(eq(membership.userId, u.id));
  const roleOf = new Map(memberships.map((m) => [m.teamId, m.role]));
  // Members see the boards of their own teams; org owners, admins and viewers see every team.
  const seesAll = u.orgRole !== null;
  return {
    id: u.id,
    orgId: u.orgId,
    name: u.name,
    email: u.email,
    orgRole: u.orgRole,
    teams: teams
      .filter((t) => seesAll || roleOf.has(t.id))
      .map((t) => ({ id: t.id, name: t.name, keyPrefix: t.keyPrefix, role: roleOf.get(t.id) ?? null, promptVisibility: t.promptVisibility })),
  };
}

/**
 * The signed-in user. SSO is not built yet: in development the viewer is whichever seeded user the
 * switcher picked, and outside development there is no way to sign in at all.
 */
export const getViewer = cache(async (): Promise<Viewer> => {
  // Read the request first: who is looking can never be decided at build time.
  const picked = (await cookies()).get(DEV_USER_COOKIE)?.value;
  if (!devAuthEnabled()) throw new AccessError("Sign-in is not configured", 401);
  const viewer = (await loadViewer(picked)) ?? (await loadViewer(undefined));
  if (!viewer) throw new AccessError("No users exist yet; run `pnpm db:seed`", 401);
  return viewer;
});

export const isOrgAdmin = (v: Viewer) => v.orgRole === "owner" || v.orgRole === "admin";

export function teamRole(v: Viewer, teamId: string): TeamRole | null {
  return v.teams.find((t) => t.id === teamId)?.role ?? null;
}

/** Team admins and org admins: may edit any task in the team and see private ones. */
export function isTeamAdmin(v: Viewer, teamId: string): boolean {
  return isOrgAdmin(v) || teamRole(v, teamId) === "admin";
}

/** The teams whose settings the viewer may change: all of them for an org admin, else the ones they administer. */
export function adminTeams(v: Viewer): ViewerTeam[] {
  return v.teams.filter((t) => isTeamAdmin(v, t.id));
}

/** Settings appear for team and org admins only. */
export function seesSettings(v: Viewer): boolean {
  return adminTeams(v).length > 0 || isOrgAdmin(v);
}

/** Members plan and edit tasks; viewers are read-only. */
export function canEditIn(v: Viewer, teamId: string): boolean {
  return isTeamAdmin(v, teamId) || teamRole(v, teamId) === "member";
}

/** Members move their own tasks; team admins move any. */
export function canMove(v: Viewer, t: { teamId: string; ownerId: string | null }): boolean {
  return isTeamAdmin(v, t.teamId) || (teamRole(v, t.teamId) === "member" && t.ownerId === v.id);
}
