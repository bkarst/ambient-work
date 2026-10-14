// Personal router keys (spec § Sign-in and onboarding: API-key traffic). Where the org's provider keys
// pay, as with OpenCode, each person needs a router key of their own. A person signed in to the
// dashboard creates one per machine on the Setup page and hands it to the install command, which
// writes it into the harness's configuration. The router's auth hook asks the dashboard whether a key
// is good (router/dev_auth.py), and the worker finds whose a call is by the key's hash in `api_key`,
// as it does for any key. Only the hash is stored; LiteLLM records the same SHA-256 on every call.
import "server-only";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { apiKey, user } from "@ambiently/db";
import { and, asc, eq, isNull, like } from "drizzle-orm";
import { db } from "./db";
import { devAuthEnabled } from "./viewer";

export const ROUTER_KEY_PREFIX = "awk_";
/** How often a key's last use is written: once a minute is enough to show it on the Setup page. */
const LAST_USED_EVERY_MS = 60_000;

/** The hash LiteLLM records for a key (`hash_token`), which is what the worker looks keys up by. */
export const hashRouterKey = (key: string) => createHash("sha256").update(key).digest("hex");

export const newRouterKey = () => ROUTER_KEY_PREFIX + randomBytes(32).toString("base64url");

/** The product's own key, which the router presents to ask about a key. Development has a fixed one. */
function systemKey(): string | null {
  return process.env.AMBIENT_SYSTEM_KEY || (devAuthEnabled() ? "sk-dev-system" : null);
}

/** Whether a request comes from the router, by the system key it sends. The comparison takes the same time whatever was sent. */
export function fromRouter(request: Request): boolean {
  const expected = systemKey();
  const sent = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!expected || !sent) return false;
  const [a, b] = [Buffer.from(sent), Buffer.from(expected)];
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Whose a key is, if it is a personal key that works: not revoked, and its person not disabled. */
export async function verifyRouterKey(key: unknown): Promise<{ userId: string; orgId: string } | null> {
  if (typeof key !== "string" || !key.startsWith(ROUTER_KEY_PREFIX) || key.length > 200) return null;
  const [row] = await db
    .select({ id: apiKey.id, userId: apiKey.userId, orgId: apiKey.orgId, lastUsedAt: apiKey.lastUsedAt })
    .from(apiKey)
    .innerJoin(user, eq(user.id, apiKey.userId))
    .where(and(eq(apiKey.keyHash, hashRouterKey(key)), isNull(apiKey.revokedAt), isNull(user.disabledAt)));
  if (!row?.userId) return null;
  if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > LAST_USED_EVERY_MS) {
    await db.update(apiKey).set({ lastUsedAt: new Date() }).where(eq(apiKey.id, row.id));
  }
  return { userId: row.userId, orgId: row.orgId };
}

/** A person's personal router keys that still work, one per machine, for the Setup page. */
export async function routerKeys(userId: string) {
  return db
    .select({ id: apiKey.id, label: apiKey.harnessLabel, prefix: apiKey.litellmKeyAlias, createdAt: apiKey.createdAt, lastUsedAt: apiKey.lastUsedAt })
    .from(apiKey)
    .where(and(eq(apiKey.userId, userId), isNull(apiKey.revokedAt), like(apiKey.litellmKeyAlias, `${ROUTER_KEY_PREFIX}%`)))
    .orderBy(asc(apiKey.createdAt));
}
