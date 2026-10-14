// Hook events from sessions the router never sees (spec § Harness integrations, Remote control
// sessions): Claude Code's remote control, and every Cursor session. The install command's forwarder sends them with a per-person hook token, which says
// whose they are and allows nothing but adding events (spec § Sign-in and onboarding, Hook
// authentication). They are masked here, before anything is stored, and the worker takes them from
// `hook_event` (services/worker/src/hooks.ts).
import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { hookEvent, hookToken, user, type Tx } from "@ambiently/db";
import { redactDeep } from "@ambiently/worker/redact";
import { storable } from "@ambiently/worker/storable";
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

/** A batch, its events checked one by one: one that is not an event is refused on its own (`ingestHookEvents`). */
export const hookBatchSchema = z.object({ events: z.array(z.unknown()).max(500) });

/** Identifiers in an event, kept when its text cannot be checked or stored. Nothing a person or the agent wrote is among them. */
const IDS = new Set(["requestId", "model", "promptId", "toolUseId", "tool", "agentId", "reason"]);

/** An event's identifiers and numbers, and nothing else. */
function idsOnly(data: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(data).filter(([k, v]) => (typeof v === "string" ? IDS.has(k) : v === null || typeof v !== "object")));
}

/** The event's data with secrets masked; if it cannot be checked, only its identifiers and numbers. */
function masked(data: Record<string, unknown>): Record<string, unknown> {
  try {
    return redactDeep(data);
  } catch {
    return idsOnly(data);
  }
}

export interface HookIngest {
  received: number;
  /** Stored now; an event stored by an earlier try of the same batch is not counted again. */
  accepted: number;
  /** Not events this dashboard knows (a forwarder newer than it, say), and not stored. */
  refused: number;
  /** Stored with only their identifiers and numbers, as the rest would not store. */
  reduced: number;
}

/**
 * Stores a batch for the worker. A retried event is stored once.
 *
 * No event holds up the others. The forwarder sends a batch the dashboard fails on again, from the
 * front of its queue, so one event that could never be stored would keep every later one out (it
 * did, for a day, over a NUL in a tool's output). So an event that is not one is refused, one that
 * will not store is kept with its identifiers and numbers only, and the batch fails, to be sent
 * again, only when even those cannot be stored: the database's trouble, not the event's.
 */
export async function ingestHookEvents(sender: HookSender, input: unknown): Promise<HookIngest> {
  const { events } = hookBatchSchema.parse(input);
  const latest = Date.now() + CLOCK_SKEW_MS;
  const rows: (typeof hookEvent.$inferInsert)[] = [];
  const refusals: string[] = [];
  for (const raw of events) {
    // Text Postgres cannot take is replaced first, so an identifier holding some cannot fail the batch either.
    const parsed = eventSchema.safeParse(storable(raw));
    if (!parsed.success) {
      refusals.push(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
      continue;
    }
    const e = parsed.data;
    rows.push({
      orgId: sender.orgId, userId: sender.userId, harness: e.harness, externalSessionId: e.sessionId, kind: e.kind, eventId: e.id,
      data: masked(e.data), at: new Date(Math.min(new Date(e.at).getTime(), latest)),
    });
  }
  if (refusals.length) console.error(`[hooks] refused ${refusals.length} of ${events.length} events:`, refusals.slice(0, 3).join(" | "));
  const result: HookIngest = { received: events.length, accepted: 0, refused: refusals.length, reduced: 0 };
  if (!rows.length) return result;

  const insert = (batch: typeof rows) =>
    db.insert(hookEvent).values(batch).onConflictDoNothing({ target: [hookEvent.orgId, hookEvent.eventId] }).returning({ id: hookEvent.id });
  try {
    result.accepted = (await insert(rows)).length;
  } catch {
    for (const row of rows) {
      try {
        result.accepted += (await insert([row])).length;
      } catch (err) {
        result.accepted += (await insert([{ ...row, data: idsOnly(row.data) }])).length;
        result.reduced++;
        console.error(`[hooks] event ${row.eventId} would not store; kept its identifiers and numbers only:`, err instanceof Error ? err.message : err);
      }
    }
  }
  return result;
}

/** A person's hook tokens that still work, one per machine, for the Setup page. */
export async function hookTokens(userId: string) {
  return db
    .select({ id: hookToken.id, label: hookToken.label, createdAt: hookToken.createdAt, lastUsedAt: hookToken.lastUsedAt })
    .from(hookToken)
    .where(and(eq(hookToken.userId, userId), isNull(hookToken.revokedAt)))
    .orderBy(asc(hookToken.createdAt));
}
