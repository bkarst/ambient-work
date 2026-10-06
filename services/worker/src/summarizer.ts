// Incremental task summaries (spec § Task detection and summarization). A small model, called
// through the LiteLLM proxy under a system key so its cost lands in the same ledger as overhead.
// Disabled unless SUMMARIZER_MODEL (or the org's summarizer model) is set; cards then keep their
// first-prompt titles.
import { org, signal, summary, task, taskEvent, turn, type Db, type TaskSuggestion } from "@ambient/db";
import { and, asc, desc, eq, gt, isNotNull, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { notifyTask } from "./tasks";

export interface SummarizerConfig {
  proxyUrl: string;
  apiKey: string;
  /** Fallback when the org has not chosen a model. */
  model: string | null;
  fetch?: typeof fetch;
}

export function summarizerConfigFromEnv(): SummarizerConfig | null {
  const proxyUrl = process.env.LITELLM_PROXY_URL;
  const apiKey = process.env.LITELLM_SYSTEM_KEY;
  if (!proxyUrl || !apiKey) return null;
  return { proxyUrl, apiKey, model: process.env.SUMMARIZER_MODEL ?? null };
}

export const summarySchema = z.object({
  title: z.string().min(1).max(80),
  description: z.string().max(400),
  keywords: z.array(z.string()).max(8).default([]),
});
export type SummaryOutput = z.infer<typeof summarySchema>;

const SYSTEM = `You maintain the title and description of a task card that tracks work a developer is doing with a coding agent.
Reply with one JSON object and nothing else:
{"title": string, "description": string, "keywords": string[]}
- title: an imperative verb phrase of at most 80 characters, such as "Fix flaky login test".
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
    "New user prompts:",
    // ~1,000 tokens each
    ...prompts.map((p, i) => `${i + 1}. ${cut(p.prompt ?? "", 4000)}`),
    "",
    `Last assistant message: ${cut(turns[0]?.reply ?? "(none)", 2000)}`,
    "",
    `Signals since the last summary: ${signals.map((s) => `${s.kind}${s.partial ? " (partial)" : ""}=${s.outcome}`).join(", ") || "(none)"}`,
  ];
  return { digest: lines.join("\n"), orgId: t.orgId, teamId: t.teamId };
}

async function complete(cfg: SummarizerConfig, model: string, digest: string) {
  const res = await (cfg.fetch ?? fetch)(`${cfg.proxyUrl.replace(/\/$/, "")}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify({
      model,
      max_tokens: 400,
      messages: [
        { role: "system", content: SYSTEM },
        { role: "user", content: digest },
      ],
      metadata: { tags: ["ambient-work:overhead", "ambient-work:summarizer"] },
    }),
  });
  if (!res.ok) throw new Error(`summarizer HTTP ${res.status}`);
  const body = (await res.json()) as {
    choices?: { message?: { content?: string } }[];
    usage?: { total_tokens?: number };
  };
  const text = body.choices?.[0]?.message?.content ?? "";
  const json = /\{[\s\S]*\}/.exec(text)?.[0];
  return {
    parsed: summarySchema.safeParse(json ? safeJson(json) : null),
    tokens: body.usage?.total_tokens ?? 0,
    cost: Number(res.headers.get("x-litellm-response-cost") ?? 0) || 0,
  };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Summarizes one task. Invalid output is retried once, then the previous summary stays. */
export async function summarizeTask(db: Db, cfg: SummarizerConfig, taskId: string): Promise<SummaryOutput | null> {
  const built = await buildDigest(db, taskId);
  if (!built) return null;
  const [o] = await db.select({ model: org.summarizerModel }).from(org).where(eq(org.id, built.orgId));
  const model = o?.model ?? cfg.model;
  if (!model) return null;

  let out: SummaryOutput | null = null;
  let tokens = 0;
  let cost = 0;
  for (let attempt = 0; attempt < 2 && !out; attempt++) {
    const res = await complete(cfg, model, built.digest);
    tokens += res.tokens;
    cost += res.cost;
    if (res.parsed.success) out = res.parsed.data;
  }

  await db.transaction(async (tx) => {
    const [t] = await tx.select().from(task).where(eq(task.id, taskId)).for("update");
    if (!t) return;
    if (!out) {
      await tx.update(task).set({ lastSummarizedAt: new Date(), summaryDueAt: null }).where(eq(task.id, taskId));
      return;
    }
    const [{ next }] = await tx
      .select({ next: sql<number>`coalesce(max(${summary.version}), 0) + 1` })
      .from(summary)
      .where(eq(summary.taskId, taskId));
    const [row] = await tx
      .insert(summary)
      .values({ orgId: t.orgId, taskId, version: next, title: out.title, description: out.description, model, tokens, cost })
      .returning({ id: summary.id });

    // Edits win: a field a user has edited is locked, and the new text becomes a suggested update.
    const suggestion: TaskSuggestion = { summaryId: row.id };
    const patch: Partial<typeof task.$inferInsert> = { keywords: out.keywords, lastSummarizedAt: new Date(), summaryDueAt: null };
    for (const f of ["title", "description"] as const) {
      if (out[f] === t[f]) continue;
      if (t.fieldLocks[f]) suggestion[f] = out[f];
      else {
        patch[f] = out[f];
        await tx.insert(taskEvent).values({ orgId: t.orgId, taskId, kind: "edit", field: f, from: t[f], to: out[f], source: "summarizer" });
      }
    }
    patch.suggestion = suggestion.title || suggestion.description ? suggestion : null;
    await tx.update(task).set(patch).where(eq(task.id, taskId));
    await notifyTask(tx, { orgId: t.orgId, teamId: t.teamId, taskId });
  });
  return out;
}

/** Summarizes every task whose debounce has elapsed. Run on a short interval by the worker. */
export async function sweepSummaries(db: Db, cfg: SummarizerConfig, now = new Date(), limit = 20): Promise<number> {
  const due = await db
    .select({ id: task.id })
    .from(task)
    .where(and(isNotNull(task.summaryDueAt), lte(task.summaryDueAt, now)))
    .orderBy(asc(task.summaryDueAt))
    .limit(limit);
  let done = 0;
  for (const { id } of due) {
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
