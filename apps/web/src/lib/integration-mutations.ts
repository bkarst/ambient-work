// Write side of Settings → Integrations and of a team's ties (spec/pms-integration.md § Connection
// lifecycle, § Tying a repository to its Jira project or monday.com board). Org admins connect,
// reconnect and disconnect; a team's admins and org admins tie its repositories. Each change checks
// the viewer's rights and writes the audit log, like every settings mutation. People connect Jira
// and monday.com through Ambiently's OAuth apps (`startOAuth`, `finishOAuth`); `connectTool` with a
// service account's or a personal token remains for the test harness, which has no one to click
// through a consent screen.
import "server-only";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { auditLog, pmsConnection, pmsContainer, projectContainer, task, taskWorkItem, teamRepo, workItem, type PmsTool, type PushSettings, type Tx } from "@ambiently/db";
import { TASK_STATUSES } from "@ambiently/db/constants";
import {
  adapterFor, authorizeUrl, disconnect, exchangeCode, OAUTH_PROVIDERS, oauthCredential, pkcePair, registerConnectionWebhooks, resumeConnection, scheduleBackfill, scheduleLinkWrite, sealSecret, ToolError,
  type ConnectionRow, type ContainerRef, type OAuthTokens, type OAuthTool,
} from "@ambiently/worker/integrations";
import { and, eq, inArray, ne } from "drizzle-orm";
import { z } from "zod";
import { db } from "./db";
import { TOOL_LABEL } from "./format";
import { integrationDeps, oauthRedirectUri, webhookUrl } from "./integrations";
import { adminTeam, requireOrgAdmin } from "./settings-queries";
import { SettingsError } from "./settings-mutations";
import { visibleTasks } from "./queries";
import { AccessError, canEditIn, isTeamAdmin, type Viewer } from "./viewer";

const audit = (tx: Tx, v: Viewer, action: string, target: string, details?: Record<string, unknown>) =>
  tx.insert(auditLog).values({ orgId: v.orgId, actorId: v.id, action, target, details });

const toolSchema = z.enum(["jira", "monday", "github"]);
export const connectSchema = z.object({
  tool: toolSchema,
  /** The site URL, account slug or organization: what the connection is called until the tool says. */
  name: z.string().trim().min(1, "Name the site or account").max(200),
  /** Jira: the service account's client id and secret as `id:secret`; monday.com: the token. Never stored in the clear when a master key is set. */
  credential: z.string().trim().min(1, "Enter the credential").max(4000),
});

/** What the tool said on connecting: the connection's id and the projects or boards it offers. */
export interface Connected {
  connectionId: string;
  containers: ContainerRef[];
  /**
   * For a Jira site or a GitHub organization, where to point the webhook and the secret to give it.
   * Shown once, here and on rotation (`rotateWebhookSecret`); never read back afterwards.
   */
  webhook: { url: string; secret: string } | null;
}

function plain(err: unknown): string {
  if (err instanceof ToolError) {
    if (err.failure === "unavailable") return "The tool could not be reached";
    // The tool's own reason says what to do: several sites to choose from, no Jira access, an authorization that ended.
    return err.failure === "auth" ? `The tool refused the authorization: ${err.message}` : err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

/** Whether a database error is Postgres's 23505: here, the tenant's unique index (the same site connected twice). */
function isUniqueViolation(err: unknown): boolean {
  const code = (e: unknown) => (e as { code?: string } | null)?.code;
  return code(err) === "23505" || code((err as { cause?: unknown } | null)?.cause) === "23505";
}

/**
 * Connects an org to a site or account. The credential is tested first, and the connection is
 * stored only once the tool has accepted it, so a failed or interrupted attempt leaves nothing
 * behind. The connection's id is made up front because the credential is sealed bound to it.
 * Each project or board is then picked (`setContainers`).
 */
export async function connectTool(v: Viewer, input: z.input<typeof connectSchema>): Promise<Connected> {
  requireOrgAdmin(v);
  const { tool, name, credential } = connectSchema.parse(input);
  return createConnection(v, tool, name, credential);
}

/** A connection's row before it is stored: the credential and a new webhook secret sealed to an id made up front. */
async function draftConnection(v: Viewer, tool: "jira" | "monday" | "github", name: string, credential: string): Promise<{ row: ConnectionRow; secret: string }> {
  const deps = integrationDeps();
  const id = randomUUID();
  const secret = randomBytes(24).toString("base64url");
  const row: ConnectionRow = {
    id, orgId: v.orgId, tool, tenantId: "", name, state: "waiting_for_webhook", connectedBy: v.id, createdAt: new Date(),
    credential: await sealSecret(deps.keys, v.orgId, id, credential), webhookSecret: await sealSecret(deps.keys, v.orgId, id, secret),
    previousWebhookSecret: null, previousSecretUntil: null, apiVersion: null, lastError: null, lastEventAt: null, pollCursor: {}, settings: {},
  };
  return { row, secret };
}

async function createConnection(v: Viewer, tool: "jira" | "monday" | "github", name: string, credential: string): Promise<Connected> {
  const deps = integrationDeps();
  const { row, secret } = await draftConnection(v, tool, name, credential);
  const id = row.id;
  let tenant: { tenantId: string; name: string };
  let containers: ContainerRef[];
  try {
    const adapter = await adapterFor(db, row, deps);
    tenant = await adapter.testCredential();
    containers = await adapter.listContainers();
  } catch (err) {
    throw new SettingsError(`Could not connect: ${plain(err)}`);
  }
  try {
    await db.transaction(async (tx) => {
      await tx.insert(pmsConnection).values({ ...row, tenantId: tenant.tenantId, name: tenant.name || name });
      await audit(tx, v, "integration.connect", `${tool}:${tenant.name || name}`, { connectionId: id });
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new SettingsError(`That ${TOOL_LABEL[tool]} site or account is already connected`);
    throw err;
  }
  return { connectionId: id, containers, webhook: tool === "monday" ? null : { url: webhookUrl(id), secret } };
}

/** The browser's side of an authorization in progress, kept in an HttpOnly cookie for ten minutes. */
export interface OAuthPending {
  state: string;
  tool: OAuthTool;
  userId: string;
  orgId: string;
  /** Jira: the site the admin named, to choose among several the authorization may reach. */
  site: string | null;
  /** monday.com: PKCE's verifier, which only this browser's request knows. */
  verifier: string | null;
  /** Set when reconnecting an existing connection. */
  connectionId: string | null;
  /** Epoch milliseconds. */
  exp: number;
}

export const OAUTH_COOKIE = "ambiently_oauth";
const OAUTH_WINDOW_MS = 10 * 60_000;

const pendingSchema = z.object({
  state: z.string().min(16), tool: z.enum(["jira", "monday"]), userId: z.string(), orgId: z.string(),
  site: z.string().nullable(), verifier: z.string().nullable(), connectionId: z.string().nullable(), exp: z.number(),
});

export const writePending = (p: OAuthPending) => Buffer.from(JSON.stringify(p)).toString("base64url");

export function readPending(cookie: string | undefined): OAuthPending | null {
  if (!cookie) return null;
  try {
    return pendingSchema.parse(JSON.parse(Buffer.from(cookie, "base64url").toString("utf8")));
  } catch {
    return null;
  }
}

export const oauthStartSchema = z.object({
  tool: z.enum(["jira", "monday"]),
  site: z.string().trim().max(200).optional(),
  connectionId: z.uuid().optional(),
});

const appMissing = (tool: OAuthTool) =>
  new SettingsError(`${TOOL_LABEL[tool]}'s app is not configured here: set AMBIENT_${tool.toUpperCase()}_CLIENT_ID and AMBIENT_${tool.toUpperCase()}_CLIENT_SECRET in .env, and restart the dashboard and the worker`);

/**
 * Starts connecting (or reconnecting) a tool through Ambiently's OAuth app: where to send the
 * admin's browser, and what to remember of the request until the tool sends it back. With the
 * fakes on, the tool's consent screen is skipped and the browser goes straight to the callback.
 */
export async function startOAuth(v: Viewer, input: z.input<typeof oauthStartSchema>): Promise<{ url: string; pending: OAuthPending }> {
  requireOrgAdmin(v);
  const { tool, site, connectionId } = oauthStartSchema.parse(input);
  if (connectionId) {
    const [c] = await db.select({ tool: pmsConnection.tool }).from(pmsConnection).where(and(eq(pmsConnection.orgId, v.orgId), eq(pmsConnection.id, connectionId)));
    if (!c || c.tool !== tool) throw new AccessError("Connection not found", 404);
  }
  const deps = integrationDeps();
  const pkce = OAUTH_PROVIDERS[tool].pkce ? pkcePair() : null;
  const pending: OAuthPending = {
    state: randomBytes(24).toString("base64url"), tool, userId: v.id, orgId: v.orgId,
    site: site ? site.replace(/^https?:\/\//, "").replace(/\/.*$/, "") : null, verifier: pkce?.verifier ?? null, connectionId: connectionId ?? null, exp: Date.now() + OAUTH_WINDOW_MS,
  };
  const redirectUri = oauthRedirectUri(tool);
  if (deps.fakes) return { url: `${redirectUri}?${new URLSearchParams({ code: "fake", state: pending.state })}`, pending };
  const app = deps.oauth?.[tool];
  if (!app) throw appMissing(tool);
  return { url: authorizeUrl(tool, app, { redirectUri, state: pending.state, codeChallenge: pkce?.challenge }), pending };
}

const sameText = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * Finishes an authorization the tool sent back: the request must be this browser's, by this admin,
 * and recent. The code is exchanged for tokens, which are tested on the tool before anything is
 * kept, then sealed as the connection's credential. A reconnect must reach the same site or account.
 */
export async function finishOAuth(
  v: Viewer,
  toolName: string,
  query: { code?: string | null; state?: string | null; error?: string | null; errorDescription?: string | null },
  pending: OAuthPending | null,
): Promise<{ connectionId: string; reconnected: boolean; choosingSite?: boolean }> {
  requireOrgAdmin(v);
  const parsed = z.enum(["jira", "monday"]).safeParse(toolName);
  if (!parsed.success) throw new AccessError("No such tool", 404);
  const tool = parsed.data;
  if (query.error) throw new SettingsError(`${TOOL_LABEL[tool]} did not authorize Ambiently: ${query.errorDescription || query.error}`);
  const matched = pending && pending.tool === tool && pending.userId === v.id && pending.orgId === v.orgId && pending.exp > Date.now() && query.state && sameText(query.state, pending.state);
  if (!matched || !query.code) throw new SettingsError("This authorization does not match a request from this browser, or it took longer than ten minutes. Start again.");
  const deps = integrationDeps();
  let tokens: OAuthTokens;
  if (deps.fakes) {
    tokens = { accessToken: "fake-access", refreshToken: "fake-refresh", expiresAt: Date.now() + 3600_000 };
  } else {
    const app = deps.oauth?.[tool];
    if (!app) throw appMissing(tool);
    try {
      tokens = await exchangeCode(tool, app, { code: query.code, redirectUri: oauthRedirectUri(tool), codeVerifier: pending.verifier }, deps.fetch);
    } catch (err) {
      throw new SettingsError(`Could not connect: ${plain(err)}`);
    }
  }
  const credential = oauthCredential(tokens);
  if (pending.connectionId) {
    await replaceCredential(v, pending.connectionId, credential, "integration.reconnect");
    return { connectionId: pending.connectionId, reconnected: true };
  }
  // Jira: the site is the one the admin granted on Atlassian's page. An authorization that reaches several waits for the admin to pick one.
  let site = pending.site ?? "";
  if (tool === "jira" && !site) {
    const sites = await grantedSites(await draftConnection(v, tool, "", credential).then((d) => d.row));
    if (sites.length > 1) return { connectionId: await holdForSiteChoice(v, credential), reconnected: false, choosingSite: true };
    site = sites[0]?.host ?? "";
  }
  const out = await createConnection(v, tool, site, credential);
  return { connectionId: out.connectionId, reconnected: false };
}

/** The Jira sites a connection's authorization reaches. */
async function grantedSites(row: ConnectionRow): Promise<{ id: string; host: string; name: string }[]> {
  try {
    const adapter = await adapterFor(db, row, integrationDeps());
    const sites = adapter.sites ? await adapter.sites() : [];
    if (!sites.length) throw new SettingsError("Atlassian granted Ambiently no Jira site. Connect again and choose a site on Atlassian's page.");
    return sites;
  } catch (err) {
    if (err instanceof SettingsError) throw err;
    throw new SettingsError(`Could not connect: ${plain(err)}`);
  }
}

/** Keeps an authorization that reaches several Jira sites until the admin picks one (`chooseSite`). An earlier one left unpicked is dropped. */
async function holdForSiteChoice(v: Viewer, credential: string): Promise<string> {
  const { row } = await draftConnection(v, "jira", "", credential);
  await db.transaction(async (tx) => {
    await tx.delete(pmsConnection).where(and(eq(pmsConnection.orgId, v.orgId), eq(pmsConnection.tool, "jira"), eq(pmsConnection.state, "choosing_site")));
    await tx.insert(pmsConnection).values({ ...row, state: "choosing_site", tenantId: `choosing:${row.id}` });
  });
  return row.id;
}

/** The sites an authorization waiting for its site choice reaches, for the admin to pick from. */
export async function sitesToChoose(v: Viewer, connectionId: string): Promise<{ id: string; host: string; name: string }[]> {
  requireOrgAdmin(v);
  const [c] = await db.select().from(pmsConnection).where(and(eq(pmsConnection.orgId, v.orgId), eq(pmsConnection.id, connectionId), eq(pmsConnection.state, "choosing_site")));
  if (!c) throw new AccessError("Connection not found", 404);
  return grantedSites(c);
}

/** Connects the site the admin picked, among those the authorization reaches; then the admin picks its projects. */
export async function chooseSite(v: Viewer, connectionId: string, siteId: string): Promise<void> {
  const sites = await sitesToChoose(v, connectionId);
  const site = sites.find((s) => s.id === siteId);
  if (!site) throw new SettingsError("That site is not one the authorization reaches");
  try {
    await db.transaction(async (tx) => {
      await tx.update(pmsConnection).set({ tenantId: site.id, name: site.host, state: "waiting_for_webhook" }).where(and(eq(pmsConnection.id, connectionId), eq(pmsConnection.state, "choosing_site")));
      await audit(tx, v, "integration.connect", `jira:${site.host}`, { connectionId });
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new SettingsError(`${site.host} is already connected`);
    throw err;
  }
}

export const containersSchema = z.object({
  connectionId: z.uuid(),
  containers: z
    .array(z.object({ externalId: z.string().min(1).max(200), statusField: z.string().max(200).optional(), assigneeField: z.string().max(200).optional(), linkField: z.string().max(200).optional() }))
    .max(200),
});

/**
 * Picks the projects or boards to connect, each in pull mode. monday.com's webhooks are created
 * here, one per board; ties are proposed by name; and the last 30 days of tasks get their links.
 */
export async function setContainers(v: Viewer, input: z.input<typeof containersSchema>): Promise<{ added: number; proposedTies: number }> {
  requireOrgAdmin(v);
  const { connectionId, containers } = containersSchema.parse(input);
  const [c] = await db.select().from(pmsConnection).where(and(eq(pmsConnection.orgId, v.orgId), eq(pmsConnection.id, connectionId)));
  if (!c) throw new AccessError("Connection not found", 404);
  const deps = integrationDeps();
  const adapter = await adapterFor(db, c, deps);
  let offered: ContainerRef[];
  try {
    offered = await adapter.listContainers();
  } catch (err) {
    throw new SettingsError(`Could not list the tool's projects or boards: ${plain(err)}`);
  }
  const chosen = containers.map((pick) => {
    const ref = offered.find((o) => o.externalId === pick.externalId);
    if (!ref) throw new SettingsError(`The tool offers no project or board ${pick.externalId}`);
    const first = (type: "status" | "people" | "link") => ref.fields?.find((f) => f.type === type)?.id ?? null;
    return { ref, statusField: pick.statusField ?? first("status"), assigneeField: pick.assigneeField ?? first("people"), linkField: pick.linkField ?? first("link") };
  });
  let proposedTies = 0;
  const added = await db.transaction(async (tx) => {
    let n = 0;
    for (const { ref, statusField, assigneeField, linkField } of chosen) {
      const inserted = await tx
        .insert(pmsContainer)
        .values({ orgId: v.orgId, connectionId, externalId: ref.externalId, key: ref.key, name: ref.name, statusField, assigneeField, linkField })
        .onConflictDoNothing()
        .returning({ id: pmsContainer.id });
      if (!inserted.length) continue;
      n++;
      proposedTies += await proposeTiesByName(tx, v.orgId, inserted[0].id, ref);
    }
    await audit(tx, v, "integration.containers", `${c.tool}:${c.name}`, { connectionId, containers: chosen.map((x) => x.ref.externalId) });
    await scheduleBackfill(tx, v.orgId);
    return n;
  });
  // The tool's webhooks: Jira's one for every connected project, each new monday.com board's (worker's webhooks.ts).
  const fresh = chosen.length
    ? await db.select().from(pmsContainer).where(and(eq(pmsContainer.connectionId, c.id), inArray(pmsContainer.externalId, chosen.map((x) => x.ref.externalId))))
    : [];
  try {
    if (fresh.length) await registerConnectionWebhooks(db, deps, c, fresh);
  } catch (err) {
    // Polling still brings the changes; for Jira the page then offers the URL and secret for an admin webhook instead.
    console.error("[integrations] registering webhooks:", plain(err));
  }
  return { added, proposedTies };
}

/**
 * A container whose key or name matches a repository's name is proposed as its tie, never applied
 * on its own (spec: How ties get made, 2). `payments-api` against Jira's `PAY` "Payments", or a
 * board called "Payments API".
 */
async function proposeTiesByName(tx: Tx, orgId: string, containerId: string, ref: ContainerRef): Promise<number> {
  const repos = await tx.select({ repo: teamRepo.repo }).from(teamRepo).where(eq(teamRepo.orgId, orgId));
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const name = norm(ref.name);
  const key = ref.key?.toLowerCase() ?? "";
  let n = 0;
  for (const { repo } of repos) {
    const project = repo.slice(repo.lastIndexOf("/") + 1);
    const p = norm(project);
    const matches = ref.externalId === repo || (name.length >= 3 && (p.includes(name) || name.includes(p))) || (key.length >= 3 && p.startsWith(key));
    if (!matches) continue;
    const inserted = await tx.insert(projectContainer).values({ orgId, repo, containerId, source: "name", state: "proposed" }).onConflictDoNothing().returning({ id: projectContainer.id });
    n += inserted.length;
  }
  return n;
}

export const rotateSchema = z.object({ connectionId: z.uuid(), credential: z.string().trim().min(1, "Enter the credential").max(4000) });

/** A new service account credential or token, for the test harness's connections (people reconnect through the app). */
export async function rotateCredential(v: Viewer, input: z.input<typeof rotateSchema>): Promise<void> {
  requireOrgAdmin(v);
  const { connectionId, credential } = rotateSchema.parse(input);
  await replaceCredential(v, connectionId, credential, "integration.rotate");
}

/**
 * A new credential, tested before it replaces the old one, and only if it reaches the same site or
 * account: an authorization for another site would quietly move the connection. A failing
 * connection resumes on it.
 */
async function replaceCredential(v: Viewer, connectionId: string, credential: string, action: string): Promise<void> {
  const [c] = await db.select().from(pmsConnection).where(and(eq(pmsConnection.orgId, v.orgId), eq(pmsConnection.id, connectionId)));
  if (!c) throw new AccessError("Connection not found", 404);
  const deps = integrationDeps();
  const sealed = await sealSecret(deps.keys, v.orgId, c.id, credential);
  let tenant: { tenantId: string };
  try {
    tenant = await (await adapterFor(db, { ...c, credential: sealed }, deps)).testCredential();
  } catch (err) {
    throw new SettingsError(`The tool refused the new authorization: ${plain(err)}`);
  }
  if (tenant.tenantId !== c.tenantId) throw new SettingsError(`That authorization reaches a different ${TOOL_LABEL[c.tool]} site or account than ${c.name}`);
  await db.transaction(async (tx) => {
    await tx.update(pmsConnection).set({ credential: sealed }).where(eq(pmsConnection.id, c.id));
    if (c.state === "credential_failed") await resumeConnection(tx, c.id);
    await audit(tx, v, action, `${c.tool}:${c.name}`, { connectionId });
  });
}

/** A new webhook secret; the old one keeps working for 24 hours. Returns the new secret, shown once. */
export async function rotateWebhookSecret(v: Viewer, connectionId: string): Promise<string> {
  requireOrgAdmin(v);
  z.uuid().parse(connectionId);
  const [c] = await db.select().from(pmsConnection).where(and(eq(pmsConnection.orgId, v.orgId), eq(pmsConnection.id, connectionId)));
  if (!c) throw new AccessError("Connection not found", 404);
  const deps = integrationDeps();
  const secret = randomBytes(24).toString("base64url");
  await db.transaction(async (tx) => {
    await tx
      .update(pmsConnection)
      .set({ webhookSecret: await sealSecret(deps.keys, v.orgId, c.id, secret), previousWebhookSecret: c.webhookSecret, previousSecretUntil: new Date(Date.now() + 24 * 60 * 60 * 1000) })
      .where(eq(pmsConnection.id, c.id));
    await audit(tx, v, "integration.rotate_secret", `${c.tool}:${c.name}`, { connectionId });
  });
  return secret;
}

/** Disconnects a whole connection, removing what Ambiently wrote in the tool when asked. */
export async function disconnectTool(v: Viewer, connectionId: string, removeWritten: boolean): Promise<{ linksRemoved: number; linksFailed: number }> {
  requireOrgAdmin(v);
  z.uuid().parse(connectionId);
  const [c] = await db.select().from(pmsConnection).where(and(eq(pmsConnection.orgId, v.orgId), eq(pmsConnection.id, connectionId)));
  if (!c) throw new AccessError("Connection not found", 404);
  const result = await disconnect(db, integrationDeps(), { connectionId, removeWritten, actorId: v.id });
  await db.insert(auditLog).values({ orgId: v.orgId, actorId: v.id, action: "integration.disconnect", target: `${c.tool}:${c.name}`, details: { connectionId, removeWritten, ...result } });
  return result;
}

// -- ties ---------------------------------------------------------------------------------------

/** The repository must be the team's, and the viewer must administer that team. */
async function ownRepo(v: Viewer, teamId: string, repo: string): Promise<{ keyPrefix: string }> {
  const t = await adminTeam(v, teamId);
  const [row] = await db.select({ repo: teamRepo.repo }).from(teamRepo).where(and(eq(teamRepo.teamId, t.id), eq(teamRepo.repo, repo)));
  if (!row) throw new AccessError("Repository not found", 404);
  return { keyPrefix: t.keyPrefix };
}

/** Ties a repository to a container, by a team admin's or org admin's hand. A proposal becomes the tie. */
export async function tieRepo(v: Viewer, teamId: string, repo: string, containerId: string): Promise<void> {
  z.uuid().parse(containerId);
  const t = await ownRepo(v, teamId, repo);
  const [k] = await db.select({ id: pmsContainer.id, name: pmsContainer.name }).from(pmsContainer).where(and(eq(pmsContainer.orgId, v.orgId), eq(pmsContainer.id, containerId)));
  if (!k) throw new AccessError("Project or board not found", 404);
  await db.transaction(async (tx) => {
    await tx
      .insert(projectContainer)
      .values({ orgId: v.orgId, repo, containerId, source: "admin", state: "active", createdBy: v.id })
      .onConflictDoUpdate({ target: [projectContainer.orgId, projectContainer.repo, projectContainer.containerId], set: { state: "active", createdBy: v.id } });
    await audit(tx, v, "tie.add", t.keyPrefix, { repo, container: k.name });
  });
}

/** Unties, or declines a proposal. Existing links stay; only future candidates narrow. */
export async function untieRepo(v: Viewer, teamId: string, repo: string, containerId: string): Promise<void> {
  z.uuid().parse(containerId);
  const t = await ownRepo(v, teamId, repo);
  await db.transaction(async (tx) => {
    const gone = await tx.delete(projectContainer).where(and(eq(projectContainer.orgId, v.orgId), eq(projectContainer.repo, repo), eq(projectContainer.containerId, containerId))).returning({ state: projectContainer.state });
    if (gone.length) await audit(tx, v, gone[0].state === "proposed" ? "tie.decline" : "tie.remove", t.keyPrefix, { repo, containerId });
  });
}

/** Whether the viewer may tie this team's repositories. */
export const canTie = (v: Viewer, teamId: string) => isTeamAdmin(v, teamId);

export type { PmsTool };

// -- push mode (spec/pms-integration.md § Modes: pull and push) ----------------------------------

export const pushModeSchema = z.object({
  containerId: z.uuid(),
  issueType: z.string().trim().max(50).optional(),
  requiredFields: z.record(z.string(), z.string().trim().max(2000)).optional(),
  groupId: z.string().trim().max(200).optional(),
  descriptionField: z.string().trim().max(200).optional(),
  statusMap: z.record(z.string(), z.string().trim().max(200)).optional(),
  acknowledged: z.literal(true, { error: "Confirm that titles and descriptions will be written into the tool" }),
});

/**
 * Switches a project or board to push mode, with what creating there needs. The tool is asked again
 * what it requires, so a stale form cannot slip a field past it: Jira's required fields must each
 * have a value, and one no form can fill refuses the switch by name. Only tasks active from now on
 * are pushed. Each tied repository without a push target gets this container as its target.
 */
export async function switchToPush(v: Viewer, input: z.input<typeof pushModeSchema>): Promise<{ targets: number }> {
  requireOrgAdmin(v);
  const p = pushModeSchema.parse(input);
  const [row] = await db.select({ k: pmsContainer, c: pmsConnection }).from(pmsContainer).innerJoin(pmsConnection, eq(pmsConnection.id, pmsContainer.connectionId)).where(and(eq(pmsContainer.orgId, v.orgId), eq(pmsContainer.id, p.containerId)));
  if (!row) throw new AccessError("Project or board not found", 404);
  const { k, c } = row;
  const adapter = await adapterFor(db, c, integrationDeps());
  if (!adapter.pushRequirements || !adapter.createWorkItem) throw new SettingsError("Push mode is for Jira projects and monday.com boards");
  let req;
  try {
    req = await adapter.pushRequirements({ externalId: k.externalId, key: k.key, name: k.name, statusField: k.statusField, assigneeField: k.assigneeField, linkField: k.linkField }, p.issueType);
  } catch (err) {
    throw new SettingsError(`Could not read what ${TOOL_LABEL[c.tool]} needs: ${plain(err)}`);
  }
  const settings: PushSettings = { ...k.pushSettings, since: new Date().toISOString() };
  if (req.tool === "jira") {
    const unsupported = req.requiredFields.filter((f) => f.kind === "unsupported");
    if (unsupported.length) throw new SettingsError(`Jira requires ${unsupported.map((f) => f.name).join(", ")} on every new issue, and Ambiently cannot fill ${unsupported.length === 1 ? "it" : "them"} in. Give ${unsupported.length === 1 ? "it" : "them"} a default in Jira, or choose another issue type.`);
    const requiredFields: Record<string, unknown> = {};
    const missing: string[] = [];
    for (const f of req.requiredFields) {
      const value = p.requiredFields?.[f.id]?.trim();
      if (!value) missing.push(f.name);
      else if (f.kind === "option") {
        if (!f.options?.some((o) => o.id === value)) throw new SettingsError(`${value} is not one of ${f.name}'s values`);
        requiredFields[f.id] = { id: value };
      } else requiredFields[f.id] = value;
    }
    if (missing.length) throw new SettingsError(`Give a value for ${missing.join(", ")}: Jira requires ${missing.length === 1 ? "it" : "them"} on every new issue`);
    Object.assign(settings, { issueType: req.issueType, requiredFields });
  } else {
    const groupId = p.groupId || req.groupId;
    if (!groupId || !req.groups.some((g) => g.id === groupId)) throw new SettingsError("Choose the group new items go into");
    if (p.descriptionField && !req.longTextColumns.some((col) => col.id === p.descriptionField)) throw new SettingsError("Choose a long-text column for descriptions, or none");
    const statusMap: PushSettings["statusMap"] = {};
    for (const status of TASK_STATUSES) {
      const label = p.statusMap ? p.statusMap[status] ?? "" : req.statusMap[status] ?? "";
      if (!label) continue;
      if (!req.statusLabels.includes(label)) throw new SettingsError(`${label} is not one of the board's status labels`);
      statusMap[status] = label;
    }
    Object.assign(settings, { groupId, statusMap, descriptionField: p.descriptionField || undefined });
  }
  return db.transaction(async (tx) => {
    await tx.update(pmsContainer).set({ mode: "push", pushSettings: settings }).where(eq(pmsContainer.id, k.id));
    // A tied repository with no push target yet takes this one; one that pushes elsewhere keeps its target.
    const ties = await tx.select({ repo: projectContainer.repo }).from(projectContainer).where(and(eq(projectContainer.containerId, k.id), eq(projectContainer.state, "active")));
    const taken = ties.length
      ? new Set((await tx.select({ repo: projectContainer.repo }).from(projectContainer).where(and(eq(projectContainer.orgId, v.orgId), inArray(projectContainer.repo, ties.map((t) => t.repo)), eq(projectContainer.pushTarget, true), ne(projectContainer.containerId, k.id)))).map((r) => r.repo))
      : new Set<string>();
    const free = ties.map((t) => t.repo).filter((r) => !taken.has(r));
    if (free.length) await tx.update(projectContainer).set({ pushTarget: true }).where(and(eq(projectContainer.containerId, k.id), inArray(projectContainer.repo, free)));
    await audit(tx, v, "integration.push.on", `${c.tool}:${k.name}`, { containerId: k.id, issueType: settings.issueType, groupId: settings.groupId, statusMap: settings.statusMap, descriptionField: settings.descriptionField, targets: free });
    return { targets: free.length };
  });
}

/** Back to pull mode: nothing more is created or updated; items already created stay, linked like any other. */
export async function switchToPull(v: Viewer, containerId: string): Promise<void> {
  requireOrgAdmin(v);
  z.uuid().parse(containerId);
  const [k] = await db.select().from(pmsContainer).where(and(eq(pmsContainer.orgId, v.orgId), eq(pmsContainer.id, containerId)));
  if (!k) throw new AccessError("Project or board not found", 404);
  await db.transaction(async (tx) => {
    await tx.update(pmsContainer).set({ mode: "pull" }).where(eq(pmsContainer.id, k.id));
    await tx.update(projectContainer).set({ pushTarget: false }).where(eq(projectContainer.containerId, k.id));
    await audit(tx, v, "integration.push.off", k.name, { containerId: k.id });
  });
}

/** The container a repository's tasks are pushed into, among its ties in push mode. Its team's admins and org admins. */
export async function setPushTarget(v: Viewer, teamId: string, repo: string, containerId: string): Promise<void> {
  z.uuid().parse(containerId);
  const t = await ownRepo(v, teamId, repo);
  const [tie] = await db
    .select({ id: projectContainer.id, mode: pmsContainer.mode, name: pmsContainer.name })
    .from(projectContainer)
    .innerJoin(pmsContainer, eq(pmsContainer.id, projectContainer.containerId))
    .where(and(eq(projectContainer.orgId, v.orgId), eq(projectContainer.repo, repo), eq(projectContainer.containerId, containerId), eq(projectContainer.state, "active")));
  if (!tie) throw new AccessError("Tie not found", 404);
  if (tie.mode !== "push") throw new SettingsError(`${tie.name} is not in push mode`);
  await db.transaction(async (tx) => {
    await tx.update(projectContainer).set({ pushTarget: false }).where(and(eq(projectContainer.orgId, v.orgId), eq(projectContainer.repo, repo)));
    await tx.update(projectContainer).set({ pushTarget: true }).where(eq(projectContainer.id, tie.id));
    await audit(tx, v, "tie.push_target", t.keyPrefix, { repo, container: tie.name });
  });
}

const LOCKABLE = ["title", "description", "status"] as const;

/**
 * Gives a field a person took over in the tool back to Ambiently, which writes it again at the next
 * refresh. Whoever may edit one of the item's token tasks (spec: When a person edits a pushed item).
 */
export async function clearPushLock(v: Viewer, workItemId: string, field: string): Promise<void> {
  if (!(LOCKABLE as readonly string[]).includes(field)) throw new AccessError("No such field", 404);
  z.uuid().parse(workItemId);
  const [w] = await db.select().from(workItem).where(and(eq(workItem.orgId, v.orgId), eq(workItem.id, workItemId)));
  if (!w) throw new AccessError("Work item not found", 404);
  const tasks = await db
    .select({ teamId: task.teamId })
    .from(taskWorkItem)
    .innerJoin(task, eq(task.id, taskWorkItem.taskId))
    .where(and(eq(taskWorkItem.workItemId, w.id), eq(taskWorkItem.state, "linked"), visibleTasks(v)));
  if (!tasks.some((t) => canEditIn(v, t.teamId))) throw new AccessError("Only someone who may edit one of its tasks can do that");
  await db.transaction(async (tx) => {
    await tx.update(workItem).set({ lockedFields: w.lockedFields.filter((f) => f !== field) }).where(eq(workItem.id, w.id));
    await scheduleLinkWrite(tx, w.id, new Date());
    await tx.insert(auditLog).values({ orgId: v.orgId, actorId: v.id, action: "work_item.unlock", target: w.reference, details: { field } });
  });
}

// -- a project or board for each repository (spec/pms-integration.md § Projects and boards for each repository)

export const creationSchema = z.object({
  connectionId: z.uuid(),
  on: z.boolean(),
  acknowledged: z.boolean().optional(),
});

/**
 * Turns on or off the connection's projects (Jira) or boards (monday.com) for each new repository,
 * each created in push mode. Turning it on asks the tool whether this connection can create them
 * (on Jira: the authorizing person is a Jira administrator, and the app holds the scope for it), and
 * needs the admin to acknowledge that push mode writes task titles and descriptions into the tool.
 */
export async function setContainerCreation(v: Viewer, input: z.input<typeof creationSchema>): Promise<void> {
  requireOrgAdmin(v);
  const { connectionId, on, acknowledged } = creationSchema.parse(input);
  const [c] = await db.select().from(pmsConnection).where(and(eq(pmsConnection.orgId, v.orgId), eq(pmsConnection.id, connectionId)));
  if (!c || (c.tool !== "jira" && c.tool !== "monday")) throw new AccessError("Connection not found", 404);
  const settings = { ...c.settings };
  if (on) {
    if (!acknowledged) throw new SettingsError("Confirm that new projects start in push mode, which writes task titles and descriptions into the tool");
    let reason: string | null;
    try {
      const adapter = await adapterFor(db, c, integrationDeps());
      reason = adapter.canCreateContainers ? await adapter.canCreateContainers() : `${TOOL_LABEL[c.tool]} cannot create them`;
    } catch (err) {
      throw new SettingsError(`Could not ask ${TOOL_LABEL[c.tool]}: ${plain(err)}`);
    }
    if (reason) throw new SettingsError(`Ambiently cannot create ${c.tool === "jira" ? "projects" : "boards"} on this connection: ${reason}`);
    settings.createProjects = { since: new Date().toISOString() };
  } else {
    delete settings.createProjects;
  }
  await db.transaction(async (tx) => {
    await tx.update(pmsConnection).set({ settings }).where(eq(pmsConnection.id, c.id));
    await audit(tx, v, on ? "integration.create_containers.on" : "integration.create_containers.off", `${c.tool}:${c.name}`, { connectionId });
  });
}

/** Extends the setting to the repositories mapped before it was turned on, which it otherwise leaves alone. */
export async function includeExistingRepos(v: Viewer, connectionId: string): Promise<void> {
  requireOrgAdmin(v);
  z.uuid().parse(connectionId);
  const [c] = await db.select().from(pmsConnection).where(and(eq(pmsConnection.orgId, v.orgId), eq(pmsConnection.id, connectionId)));
  if (!c) throw new AccessError("Connection not found", 404);
  if (!c.settings.createProjects) throw new SettingsError("Turn on creating projects or boards first");
  await db.transaction(async (tx) => {
    await tx.update(pmsConnection).set({ settings: { ...c.settings, createProjects: { ...c.settings.createProjects!, includeExisting: true } } }).where(eq(pmsConnection.id, c.id));
    await audit(tx, v, "integration.create_containers.existing", `${c.tool}:${c.name}`, { connectionId });
  });
}
