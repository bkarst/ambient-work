// Write side of Settings → Integrations and of a team's ties (spec/pms-integration.md § Connection
// lifecycle, § Tying a repository to its Jira project or monday.com board). Org admins connect,
// rotate and disconnect; a team's admins and org admins tie its repositories. Each change checks
// the viewer's rights and writes the audit log, like every settings mutation.
import "server-only";
import { randomBytes, randomUUID } from "node:crypto";
import { auditLog, pmsConnection, pmsContainer, projectContainer, teamRepo, type PmsTool, type Tx } from "@ambiently/db";
import { adapterFor, disconnect, openSecret, resumeConnection, scheduleBackfill, sealSecret, ToolError, type ConnectionRow, type ContainerRef } from "@ambiently/worker/integrations";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "./db";
import { TOOL_LABEL } from "./format";
import { dashboardUrl, integrationDeps } from "./integrations";
import { adminTeam, requireOrgAdmin } from "./settings-queries";
import { SettingsError } from "./settings-mutations";
import { AccessError, isTeamAdmin, type Viewer } from "./viewer";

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
    return err.failure === "auth" ? "The tool refused the credential" : err.failure === "unavailable" ? "The tool could not be reached" : err.message;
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
  const deps = integrationDeps();
  const id = randomUUID();
  const secret = randomBytes(24).toString("base64url");
  const row: ConnectionRow = {
    id, orgId: v.orgId, tool, tenantId: "", name, state: "waiting_for_webhook", connectedBy: v.id, createdAt: new Date(),
    credential: await sealSecret(deps.keys, v.orgId, id, credential), webhookSecret: await sealSecret(deps.keys, v.orgId, id, secret),
    previousWebhookSecret: null, previousSecretUntil: null, apiVersion: null, lastError: null, lastEventAt: null, pollCursor: {},
  };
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
  return { connectionId: id, containers, webhook: tool === "monday" ? null : { url: `${dashboardUrl()}/api/v1/integrations/${id}`, secret } };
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
  if (c.tool === "monday") {
    const secret = c.webhookSecret ? await openSecret(deps.keys, v.orgId, c.id, c.webhookSecret) : "";
    const url = `${dashboardUrl()}/api/v1/integrations/${c.id}?secret=${encodeURIComponent(secret)}`;
    await adapter.registerWebhooks(chosen.map((x) => x.ref), url).catch((err) => console.error("[integrations] registering webhooks:", plain(err)));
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

/** A new credential, tested before it replaces the old one. A failing connection resumes on it. */
export async function rotateCredential(v: Viewer, input: z.input<typeof rotateSchema>): Promise<void> {
  requireOrgAdmin(v);
  const { connectionId, credential } = rotateSchema.parse(input);
  const [c] = await db.select().from(pmsConnection).where(and(eq(pmsConnection.orgId, v.orgId), eq(pmsConnection.id, connectionId)));
  if (!c) throw new AccessError("Connection not found", 404);
  const deps = integrationDeps();
  const sealed = await sealSecret(deps.keys, v.orgId, c.id, credential);
  try {
    await (await adapterFor(db, { ...c, credential: sealed }, deps)).testCredential();
  } catch (err) {
    throw new SettingsError(`The tool refused the new credential: ${plain(err)}`);
  }
  await db.transaction(async (tx) => {
    await tx.update(pmsConnection).set({ credential: sealed }).where(eq(pmsConnection.id, c.id));
    if (c.state === "credential_failed") await resumeConnection(tx, c.id);
    await audit(tx, v, "integration.rotate", `${c.tool}:${c.name}`, { connectionId });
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
