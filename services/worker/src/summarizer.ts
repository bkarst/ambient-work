// Incremental task summaries (spec § Task detection and summarization). A small model, called
// through the LiteLLM proxy under a system key so its cost lands in the same ledger as overhead.
// Off until the proxy URL and system key are set and a model is named (config.ts); cards then keep
// their first-prompt titles.
import { scheduleTaskLinks } from "./integrations/associations";
import { org, signal, summary, task, taskEvent, turn, type Db, type TaskSuggestion, type Tx } from "@ambiently/db";
import { and, asc, desc, eq, gt, isNotNull, lte, sql } from "drizzle-orm";
import { z } from "zod";
import type { ModelConfig } from "./config";
import { chatCompletion } from "./model";
import { metrics } from "./metrics";
import { redact, redactDeep } from "./redact";
import { notifyTask } from "./tasks";

export const summarySchema = z.object({
  title: z.string().min(1).max(80),
  description: z.string().max(400),
  keywords: z.array(z.string()).max(8).default([]),
});
export type SummaryOutput = z.infer<typeof summarySchema>;

const SYSTEM = `You maintain the title and description of a task card that tracks work a developer is doing with a coding agent.
Reply with one JSON object and nothing else:
{"title": string, "description": string, "keywords": string[]}
- title: what the work is, as an imperative verb phrase of about 5 words and never more than 8, such as "Fix flaky login test" or "Move dashboard to port 4100". Never quote or paraphrase the prompt itself.
- description: the goal, the approach and the current state, in at most 3 sentences and 400 characters.
- keywords: up to 8 short terms that identify the work.
Describe only what the digest supports. Keep the current title when it still fits.`;

const cut = (text: string, chars: number) => (text.length > chars ? `${text.slice(0, chars)}…` : text);

/** A capped digest, never the full transcript: roughly 1,500 to 3,000 tokens. */
export async function buildDigest(db: Db, taskId: string): Promise<{ digest: string; orgId: string; teamId: string } | null> {
  const [t] = await db.select().from(task).where(eq(task.id, taskId));
  if (!t) return null;
  const since = t.lastSummarizedAt ?? new Date(0);
  const turns = await db
    .select({ prompt: turn.promptText, reply: turn.lastAssistantText, startedAt: turn.startedAt })
    .from(turn)
    .where(eq(turn.taskId, taskId))
    .orderBy(desc(turn.sequence), desc(turn.startedAt))
    .limit(6);
  const fresh = turns.filter((x) => x.startedAt > since);
  const prompts = (fresh.length ? fresh : turns.slice(0, 1)).reverse();
  const signals = await db
    .select({ kind: signal.kind, outcome: signal.outcome, partial: signal.partial })
    .from(signal)
    .where(and(eq(signal.taskId, taskId), gt(signal.at, since)))
    .orderBy(asc(signal.seq))
    .limit(40);

  const lines = [
    `Current title: ${t.title}`,
    `Current description: ${t.description || "(none)"}`,
    `Repository: ${t.repo ?? "unknown"}`,
    `Branch: ${t.branches.at(-1) ?? "unknown"}`,
    `Status: ${t.status}`,
    "",
    "New user prompts, each with the agent's closing reply:",
    // ~1,000 tokens each. Without the replies of earlier turns the model has the goal but not what
    // was done about it, and makes the approach up.
    ...prompts.flatMap((p, i) => [
      `${i + 1}. ${cut(p.prompt ?? "", 4000)}`,
      ...(p.reply && p !== turns[0] ? [`   Agent: ${cut(p.reply, 600)}`] : []),
    ]),
    "",
    `Last assistant message: ${cut(turns[0]?.reply ?? "(none)", 2000)}`,
    "",
    `Signals since the last summary: ${signals.map((s) => `${s.kind}${s.partial ? " (partial)" : ""}=${s.outcome}`).join(", ") || "(none)"}`,
  ];
  // Masked before it leaves for the model, whatever was stored.
  return { digest: redact(lines.join("\n")), orgId: t.orgId, teamId: t.teamId };
}

async function complete(cfg: ModelConfig, model: string, digest: string) {
  const reply = await chatCompletion(cfg, { model, system: SYSTEM, user: digest, maxTokens: 400, purpose: "summarizer" });
  const json = /\{[\s\S]*\}/.exec(reply.text)?.[0];
  return { ...reply, parsed: summarySchema.safeParse(json ? safeJson(json) : null) };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Saves a summary as the task's next version and puts it on the card. Edits win: a field a user has
 * edited is locked, and the new text becomes a suggested update.
 * @param t the task's row, locked by the caller
 */
export async function applySummary(tx: Tx, t: typeof task.$inferSelect, out: SummaryOutput, made: { model: string; tokens: number; cost: number }, at: Date): Promise<void> {
  const [{ next }] = await tx
    .select({ next: sql<number>`coalesce(max(${summary.version}), 0) + 1` })
    .from(summary)
    .where(eq(summary.taskId, t.id));
  const [row] = await tx
    .insert(summary)
    .values({ orgId: t.orgId, taskId: t.id, version: next, title: out.title, description: out.description, ...made, createdAt: at })
    .returning({ id: summary.id });

  const suggestion: TaskSuggestion = { summaryId: row.id };
  // A fresh title is what the association step compares with work items, so it looks at the task again.
  const patch: Partial<typeof task.$inferInsert> = { keywords: out.keywords, lastSummarizedAt: at, summaryDueAt: null, associationDueAt: at };
  for (const f of ["title", "description"] as const) {
    if (out[f] === t[f]) continue;
    if (t.fieldLocks[f]) suggestion[f] = out[f];
    else {
      patch[f] = out[f];
      await tx.insert(taskEvent).values({ orgId: t.orgId, taskId: t.id, kind: "edit", field: f, from: t[f], to: out[f], source: "summarizer", at });
    }
  }
  patch.suggestion = suggestion.title || suggestion.description ? suggestion : null;
  await tx.update(task).set(patch).where(eq(task.id, t.id));
  // An item push mode created shows the title and description: it is due a refresh.
  if (patch.title !== undefined || patch.description !== undefined) await scheduleTaskLinks(tx, t.id, at);
  await notifyTask(tx, { orgId: t.orgId, teamId: t.teamId, taskId: t.id });
}

/** Summarizes one task. Invalid output is retried once, then the previous summary stays. */
export async function summarizeTask(db: Db, cfg: ModelConfig, taskId: string): Promise<SummaryOutput | null> {
  const built = await buildDigest(db, taskId);
  if (!built) return null;
  const [o] = await db.select({ model: org.summarizerModel }).from(org).where(eq(org.id, built.orgId));
  const model = o?.model || cfg.model;

  let out: SummaryOutput | null = null;
  let tokens = 0;
  let cost = 0;
  for (let attempt = 0; attempt < 2 && !out; attempt++) {
    const started = performance.now();
    const res = await complete(cfg, model, built.digest).catch((err: unknown) => {
      metrics.summaries.inc(1, { outcome: "error" });
      metrics.summarySeconds.inc((performance.now() - started) / 1000);
      throw err;
    });
    metrics.summaries.inc(1, { outcome: res.parsed.success ? "ok" : res.truncated ? "truncated" : "invalid" });
    metrics.summarySeconds.inc((performance.now() - started) / 1000);
    metrics.summaryTokens.inc(res.tokens);
    metrics.summaryCost.inc(res.cost);
    tokens += res.tokens;
    cost += res.cost;
    // The model's own output is scanned too: it can repeat, or make up, something that looks like a secret.
    if (res.parsed.success) out = redactDeep(res.parsed.data);
    else if (res.truncated) {
      // The same request would be cut off again, so a retry only doubles the overhead.
      console.warn(`[summarizer] ${model} hit the output limit before finishing; if it is a reasoning model, check AMBIENT_SUMMARIZER_REASONING_EFFORT`);
      break;
    }
  }

  await db.transaction(async (tx) => {
    const [t] = await tx.select().from(task).where(eq(task.id, taskId)).for("update");
    if (!t) return;
    if (!out) {
      await tx.update(task).set({ lastSummarizedAt: new Date(), summaryDueAt: null }).where(eq(task.id, taskId));
      return;
    }
    await applySummary(tx, t, out, { model, tokens, cost }, new Date());
  });
  return out;
}

/** How long a sweep holds a task. A model call can outlast the sweep interval, and other workers sweep too. */
const CLAIM_MS = 5 * 60_000;

/** Summarizes every task whose debounce has elapsed. Run on a short interval by the worker. */
export async function sweepSummaries(db: Db, cfg: ModelConfig, now = new Date(), limit = 20): Promise<number> {
  const due = await db
    .select({ id: task.id })
    .from(task)
    .innerJoin(org, eq(org.id, task.orgId))
    // An org with its kill switch on gets no summaries; its tasks stay due and are picked up when it is lifted.
    .where(and(isNotNull(task.summaryDueAt), lte(task.summaryDueAt, now), eq(org.killSwitch, false)))
    .orderBy(asc(task.summaryDueAt))
    .limit(limit);
  let done = 0;
  for (const { id } of due) {
    // Claim it by pushing its due time out, so an overlapping sweep does not pay for the same summary.
    const claimed = await db
      .update(task)
      .set({ summaryDueAt: new Date(now.getTime() + CLAIM_MS) })
      .where(and(eq(task.id, id), isNotNull(task.summaryDueAt), lte(task.summaryDueAt, now)))
      .returning({ id: task.id });
    if (!claimed.length) continue;
    try {
      if (await summarizeTask(db, cfg, id)) done++;
    } catch (err) {
      console.error(`[summarizer] ${id}:`, err instanceof Error ? err.message : err);
      // Back off rather than retry every sweep while the proxy is down.
      await db.update(task).set({ summaryDueAt: new Date(now.getTime() + 5 * 60_000) }).where(eq(task.id, id));
    }
  }
  return done;
}
