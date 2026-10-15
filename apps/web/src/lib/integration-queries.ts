// Read side of Settings → Integrations (spec/pms-integration.md § Dashboard): each connection with
// its state and its projects or boards. Org admins only. Never a credential or a webhook secret:
// those are shown once, when made (integration-mutations.ts).
import "server-only";
import { pmsConnection, pmsContainer, user, workItem } from "@ambiently/db";
import { adapterFor } from "@ambiently/worker/integrations";
import { and, asc, eq, sql } from "drizzle-orm";
import { db } from "./db";
import { dashboardUrl, integrationDeps } from "./integrations";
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
      workItems: sql<number>`(select count(*)::int from ${workItem} where ${workItem.connectionId} = ${pmsConnection.id})`,
    })
    .from(pmsConnection)
    .leftJoin(user, eq(user.id, pmsConnection.connectedBy))
    .where(eq(pmsConnection.orgId, v.orgId))
    .orderBy(asc(pmsConnection.tool), asc(pmsConnection.createdAt));
  const containers = await db.select().from(pmsContainer).where(eq(pmsContainer.orgId, v.orgId)).orderBy(asc(pmsContainer.name));
  const base = dashboardUrl();
  return connections.map((c) => ({
    ...c,
    lastEventAt: c.lastEventAt?.toISOString() ?? null,
    createdAt: c.createdAt.toISOString(),
    /** Where the tool's webhook posts: shown to admins, since Jira's admin webhook and GitHub's organization webhook are made by hand. */
    webhookUrl: `${base}/api/v1/integrations/${c.id}`,
    containers: containers.filter((k) => k.connectionId === c.id).map((k) => ({ id: k.id, externalId: k.externalId, key: k.key, name: k.name, state: k.state, mode: k.mode, statusField: k.statusField, assigneeField: k.assigneeField, linkField: k.linkField })),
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
