// The webhooks Ambiently registers itself (spec/pms-integration.md § Getting changes back from Jira,
// § Getting changes back from monday.com): one for all of a Jira site's connected projects, made
// again whenever a project is added, and one per event on each monday.com board. Shared by the
// dashboard, when an admin picks projects or boards, and the worker, when it creates them.
import { pmsContainer, type Db } from "@ambiently/db";
import { and, eq } from "drizzle-orm";
import { containerRefs } from "./connections";
import type { ConnectionRow, ContainerRow, IntegrationDeps } from "./deps";
import { adapterFor } from "./registry";
import { openSecret } from "./secrets";

/** Where a connection's tool posts its webhooks. */
export const webhookUrlFor = (deps: Pick<IntegrationDeps, "webhookBaseUrl" | "dashboardUrl">, connectionId: string) =>
  `${(deps.webhookBaseUrl || deps.dashboardUrl).replace(/\/+$/, "")}/api/v1/integrations/${connectionId}`;

/**
 * Registers the webhooks for containers just connected. Jira: one webhook for every project of the
 * connection, replacing the one before (a service account cannot make one; then nothing is made and
 * an admin webhook is offered instead). monday.com: each new board's, with the URL carrying the
 * connection's secret. Their ids are kept, so that disconnecting removes only them.
 */
export async function registerConnectionWebhooks(db: Db, deps: IntegrationDeps, c: ConnectionRow, fresh: ContainerRow[]): Promise<void> {
  const adapter = await adapterFor(db, c, deps);
  const url = webhookUrlFor(deps, c.id);
  if (c.tool === "jira") {
    const rows = await db.select().from(pmsContainer).where(eq(pmsContainer.connectionId, c.id));
    const previous = rows.filter((k) => k.webhookIds.length);
    const made = await adapter.registerWebhooks(rows.map((k) => ({ externalId: k.externalId, key: k.key, name: k.name })), url);
    if (!Object.keys(made).length) return;
    for (const [externalId, ids] of Object.entries(made)) {
      await db.update(pmsContainer).set({ webhookIds: ids }).where(and(eq(pmsContainer.connectionId, c.id), eq(pmsContainer.externalId, externalId)));
    }
    const kept = new Set(Object.values(made).flat());
    const stale = previous.map((k) => ({ externalId: k.externalId, key: k.key, name: k.name, webhookIds: k.webhookIds.filter((id) => !kept.has(id)) })).filter((k) => k.webhookIds.length);
    if (stale.length) await adapter.removeWebhooks(stale);
  } else if (c.tool === "monday") {
    const secret = c.webhookSecret ? await openSecret(deps.keys, c.orgId, c.id, c.webhookSecret) : "";
    const made = await adapter.registerWebhooks(containerRefs(fresh), `${url}?secret=${encodeURIComponent(secret)}`);
    for (const [externalId, ids] of Object.entries(made)) {
      await db.update(pmsContainer).set({ webhookIds: ids }).where(and(eq(pmsContainer.connectionId, c.id), eq(pmsContainer.externalId, externalId)));
    }
  }
}
