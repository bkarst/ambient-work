// Credentials and webhook secrets at rest (spec/pms-integration.md § Connection lifecycle): sealed
// with the org's key, bound to the connection they belong to, never shown again or logged.
import { open, seal, type KeyRing } from "../payload-crypto";
import type { ConnectionRow } from "./deps";

/**
 * Seals a credential or webhook secret with the org's key, bound to the connection it belongs to.
 * Without a master key (local development, where payloads are unencrypted too) it is stored marked
 * as plain, never silently.
 */
export async function sealSecret(keys: KeyRing | null, orgId: string, connectionId: string, plain: string): Promise<string> {
  if (!keys) return `plain:${Buffer.from(plain, "utf8").toString("base64")}`;
  return `enc:${seal(await keys.keyFor(orgId), Buffer.from(plain, "utf8"), `connection:${connectionId}`).toString("base64")}`;
}

export async function openSecret(keys: KeyRing | null, orgId: string, connectionId: string, stored: string): Promise<string> {
  if (stored.startsWith("plain:")) return Buffer.from(stored.slice(6), "base64").toString("utf8");
  if (!stored.startsWith("enc:")) throw new Error("not a sealed secret");
  if (!keys) throw new Error("the secret is sealed and no master key is configured");
  return open(await keys.keyFor(orgId), Buffer.from(stored.slice(4), "base64"), `connection:${connectionId}`).toString("utf8");
}

/** The secrets a delivery may be signed with: the current one and, during a rotation, the previous one. */
export async function webhookSecrets(keys: KeyRing | null, c: ConnectionRow, now = new Date()): Promise<string[]> {
  const out: string[] = [];
  if (c.webhookSecret) out.push(await openSecret(keys, c.orgId, c.id, c.webhookSecret));
  if (c.previousWebhookSecret && c.previousSecretUntil && c.previousSecretUntil > now) out.push(await openSecret(keys, c.orgId, c.id, c.previousWebhookSecret));
  return out;
}
