// Webhook deliveries from Jira, monday.com and GitHub (spec/pms-integration.md § Receiving changes
// and text from the tools, step 1). The route checks each delivery against the connection's secrets,
// answers monday.com's challenge, keeps only the fields Ambiently uses, masks them, stores the
// event for the worker and answers at once. It never calls the tool or waits on the worker while
// the sender waits. Built the way hook events are (lib/hooks.ts).
import "server-only";
import { org, pmsConnection } from "@ambiently/db";
import { checkDelivery, DeliveryRefused, enqueueEvents, FakeRegistry, heardFrom, seedFakes, webhookSecrets, type IntegrationDeps, type OAuthApps, type OAuthTool } from "@ambiently/worker/integrations";
import { WrappedKeyRing, type KeyRing } from "@ambiently/worker/payload-crypto";
import { eq } from "drizzle-orm";
import { db } from "./db";

const globalForKeys = globalThis as unknown as { ambientKeys?: KeyRing | null; ambientFakes?: FakeRegistry | null };

/** Where this dashboard is reached from outside: the links written into the tools, and the webhook URLs shown to admins. */
export function dashboardUrl(): string {
  return (process.env.AMBIENT_DASHBOARD_URL || "http://localhost:4100").replace(/\/+$/, "");
}

/**
 * Where a connection's tool delivers its webhooks. AMBIENT_WEBHOOK_URL when the tools must reach
 * the dashboard at another address than people do (in development, the tunnel `pnpm service` runs,
 * which lets through only these deliveries); otherwise the dashboard's own. The links written into
 * the tools keep pointing at the dashboard.
 */
export function webhookUrl(connectionId: string): string {
  const base = (process.env.AMBIENT_WEBHOOK_URL || dashboardUrl()).replace(/\/+$/, "");
  return `${base}/api/v1/integrations/${connectionId}`;
}

/**
 * With AMBIENT_PMS_FAKE=1 every tool is an in-process fake, seeded with a few items, so the
 * dashboard can be tried with nothing real connected. The worker runs its own fake then too; the
 * two do not share state, so what the dashboard connects to is what the dashboard sees.
 */
export function fakes(): FakeRegistry | null {
  if (globalForKeys.ambientFakes !== undefined) return globalForKeys.ambientFakes;
  if (process.env.AMBIENT_PMS_FAKE !== "1") return (globalForKeys.ambientFakes = null);
  const f = new FakeRegistry();
  seedFakes(f);
  return (globalForKeys.ambientFakes = f);
}

/** Tests: a fresh set of fakes. */
export function resetFakes(): FakeRegistry | null {
  globalForKeys.ambientFakes = undefined;
  return fakes();
}

/** What the integration code needs from this process. */
export function integrationDeps(): IntegrationDeps {
  return { keys: keyRing(), fakes: fakes(), dashboardUrl: dashboardUrl(), webhookBaseUrl: process.env.AMBIENT_WEBHOOK_URL || null, oauth: oauthApps() };
}

/**
 * Ambiently's OAuth apps for Jira and monday.com (spec/pms-integration.md § Connecting a Jira site,
 * § Connecting a monday.com account), as .env configures them. A tool without one cannot be
 * connected from this dashboard. The worker reads the same settings to refresh the tokens.
 */
export function oauthApps(): OAuthApps {
  const app = (id?: string, secret?: string) => (id?.trim() && secret?.trim() ? { clientId: id.trim(), clientSecret: secret.trim() } : null);
  return {
    jira: app(process.env.AMBIENT_JIRA_CLIENT_ID, process.env.AMBIENT_JIRA_CLIENT_SECRET),
    monday: app(process.env.AMBIENT_MONDAY_CLIENT_ID, process.env.AMBIENT_MONDAY_CLIENT_SECRET),
  };
}

/** Where the tool sends the admin's browser back after authorizing: each app's registered callback (redirect) URL. */
export function oauthRedirectUri(tool: OAuthTool): string {
  return `${dashboardUrl()}/api/v1/integrations/oauth/${tool}/callback`;
}

/** The per-org keys credentials and secrets are sealed with, from the same master key the worker uses. Null without one: secrets are then stored marked plain. */
export function keyRing(): KeyRing | null {
  if (globalForKeys.ambientKeys !== undefined) return globalForKeys.ambientKeys;
  const master = process.env.AMBIENT_PAYLOAD_MASTER_KEY;
  globalForKeys.ambientKeys = master ? new WrappedKeyRing(db, Buffer.from(master, "base64")) : null;
  return globalForKeys.ambientKeys;
}

/** Handles one delivery to `POST /api/v1/integrations/{connection}`. */
export async function receiveDelivery(connectionId: string, request: Request, now = new Date()): Promise<Response> {
  if (!/^[0-9a-f-]{36}$/i.test(connectionId)) return Response.json({ error: "No such connection" }, { status: 404 });
  const [c] = await db.select().from(pmsConnection).where(eq(pmsConnection.id, connectionId));
  if (!c) return Response.json({ error: "No such connection" }, { status: 404 });
  const rawBody = await request.text();
  const headers: Record<string, string> = {};
  request.headers.forEach((v, k) => (headers[k.toLowerCase()] = v));
  let checked;
  try {
    // A delivery from the webhook Jira's app registered is signed with the app's client secret.
    checked = checkDelivery(c.tool, { headers, url: new URL(request.url), rawBody }, await webhookSecrets(keyRing(), c, now), oauthApps().jira?.clientSecret, now);
  } catch (err) {
    if (err instanceof DeliveryRefused) return Response.json({ error: err.message }, { status: 401 });
    return Response.json({ error: "Invalid delivery" }, { status: 400 });
  }
  if (checked.challenge) return Response.json({ challenge: checked.challenge });
  const [o] = await db.select({ killSwitch: org.killSwitch }).from(org).where(eq(org.id, c.orgId));
  // The kill switch: the delivery is answered and dropped. Polling catches up once it is off.
  if (o?.killSwitch) return Response.json({ accepted: 0, paused: true }, { status: 202 });
  const accepted = await db.transaction(async (tx) => {
    const n = await enqueueEvents(tx, c, checked.events, "webhook", now, checked.deliveryId);
    await heardFrom(tx, c.id, true, now);
    return n;
  });
  return Response.json({ accepted }, { status: 202 });
}
