// Hook events from sessions the router never sees (spec § Harness integrations, Remote control
// sessions): Claude Code's remote control, and every Cursor session. The install command's forwarder sends them with a per-person hook token, which says
// whose they are and allows nothing but adding events (spec § Sign-in and onboarding, Hook
// authentication). They are masked here, before anything is stored, and the worker takes them from
// `hook_event` (services/worker/src/hooks.ts).
import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { hookEvent, hookToken, user, type Tx } from "@ambient/db";
import { redactDeep } from "@ambient/worker/redact";
import { and, asc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { db } from "./db";

const PREFIX = "awh_";
/** How often the token's last use is written: once a minute is enough to show it on the Setup page. */
const LAST_USED_EVERY_MS = 60_000;
/** A developer's clock can be off; an event dated later than this ahead is taken as arriving now. */
const CLOCK_SKEW_MS = 5 * 60_000;
const MAX_EVENT_CHARS = 200_000;

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

/** Issues a hook token for one install. The token itself is returned once and never stored. */
export async function issueHookToken(tx: Tx, orgId: string, userId: string, label: string): Promise<string> {
  const token = PREFIX + randomBytes(32).toString("base64url");
  await tx.insert(hookToken).values({ orgId, userId, tokenHash: hash(token), label: label.slice(0, 100) || "this machine" });
  return token;
}

export interface HookSender {
  tokenId: string;
  orgId: string;
  userId: string;
}

/** Whose events these are, from the request's hook token; null for a missing, revoked or unknown token, or a disabled person. */
export async function hookSender(request: Request): Promise<HookSender | null> {
  const sent = /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!sent?.startsWith(PREFIX)) return null;
  const [row] = await db
    .select({ tokenId: hookToken.id, orgId: hookToken.orgId, userId: hookToken.userId, lastUsedAt: hookToken.lastUsedAt })
    .from(hookToken)
    .innerJoin(user, eq(user.id, hookToken.userId))
    .where(and(eq(hookToken.tokenHash, hash(sent)), isNull(hookToken.revokedAt), isNull(user.disabledAt)));
  if (!row) return null;
  if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > LAST_USED_EVERY_MS) {
    await db.update(hookToken).set({ lastUsedAt: new Date() }).where(eq(hookToken.id, row.tokenId));
  }
  return { tokenId: row.tokenId, orgId: row.orgId, userId: row.userId };
}

const eventSchema = z.object({
  /** The forwarder's id for the event, the same on every retry. */
  id: z.string().min(1).max(200),
  kind: z.enum(["session_start", "prompt", "tool", "stop", "session_end", "usage"]),
  harness: z.enum(["claude_code", "cursor"]),
  sessionId: z.string().min(1).max(200),
  at: z.iso.datetime({ offset: true }),
  data: z.record(z.string(), z.unknown()).refine((d) => JSON.stringify(d).length <= MAX_EVENT_CHARS, "event too large"),
});

export const hookBatchSchema = z.object({ events: z.array(eventSchema).max(500) });

/** Identifiers in an event, kept when its text cannot be checked. Nothing a person or the agent wrote is among them. */
const IDS = new Set(["requestId", "model", "promptId", "toolUseId", "tool", "agentId", "reason"]);

/** The event's data with secrets masked; if it cannot be checked, only its identifiers and numbers. */
function masked(data: Record<string, unknown>): Record<string, unknown> {
  try {
    return redactDeep(data);
  } catch {
    return Object.fromEntries(Object.entries(data).filter(([k, v]) => typeof v !== "string" || IDS.has(k)));
  }
}

/** Stores a batch for the worker. A retried event is stored once. */
export async function ingestHookEvents(sender: HookSender, input: unknown): Promise<{ received: number; accepted: number }> {
  const { events } = hookBatchSchema.parse(input);
  if (!events.length) return { received: 0, accepted: 0 };
  const latest = Date.now() + CLOCK_SKEW_MS;
  const rows = events.map((e) => ({
    orgId: sender.orgId, userId: sender.userId, harness: e.harness, externalSessionId: e.sessionId, kind: e.kind, eventId: e.id,
    data: masked(e.data), at: new Date(Math.min(new Date(e.at).getTime(), latest)),
  }));
  const stored = await db.insert(hookEvent).values(rows).onConflictDoNothing({ target: [hookEvent.orgId, hookEvent.eventId] }).returning({ id: hookEvent.id });
  return { received: events.length, accepted: stored.length };
}

/** A person's hook tokens that still work, one per machine, for the Setup page. */
export async function hookTokens(userId: string) {
  return db
    .select({ id: hookToken.id, label: hookToken.label, createdAt: hookToken.createdAt, lastUsedAt: hookToken.lastUsedAt })
    .from(hookToken)
    .where(and(eq(hookToken.userId, userId), isNull(hookToken.revokedAt)))
    .orderBy(asc(hookToken.createdAt));
}
