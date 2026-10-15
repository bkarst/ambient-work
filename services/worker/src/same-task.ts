// Whether a new prompt continues the session's current task (spec § Task detection and
// summarization). Branch and timing are proxies for intent; the prompt is where the user states
// it, so it decides. The verdict is formed before the call's transaction, so a model request never
// holds a session's lock, and `assignTask` applies it only if the session is still where it was.
import { org, session, task, turn, type Db } from "@ambiently/db";
import { and, desc, eq } from "drizzle-orm";
import type { HarnessAdapter, SessionRef } from "./adapters";
import type { ModelConfig } from "./config";
import { metrics } from "./metrics";
import { chatCompletion } from "./model";
import { redact } from "./redact";
import { keysIn, namedTasks } from "./segmentation";
import type { Transcript } from "./transcript";
import { newTurnPrompt } from "./turns";

export type Verdict = "continue" | "new";

export interface SameTaskHint {
  /** The prompt the verdict is about, as `newPrompt` will produce it. */
  prompt: string;
  /** The task the session was on when the verdict was formed. */
  taskId: string;
  verdict: Verdict;
}

/** Below this many words a prompt rarely states a goal of its own ("yes", "do the fix", "same for Codex"). */
export const SHORT_PROMPT_WORDS = 6;
const TIMEOUT_MS = 8_000;

const SYSTEM = [
  "You decide whether a developer's new prompt to a coding agent continues the task they were working on or starts a different one.",
  "Continue when the prompt follows up, corrects, extends, tests, commits, documents or asks about the same piece of work.",
  "A different task is a separate goal, even in the same repository.",
  'Answer with JSON only: {"same_task": true} or {"same_task": false}.',
].join(" ");

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/**
 * Decides on the model's say-so, with the cases that need no model settled first. Returns null
 * when the existing rules should decide: no open task, an explicit key, the org paused, or the
 * model unavailable.
 * @param transcript the call's conversation and @param ref its session, as the engine parsed them
 */
export async function sameTaskHint(db: Db, adapter: HarnessAdapter, transcript: Transcript, ref: SessionRef, cfg: ModelConfig): Promise<SameTaskHint | null> {
  if (ref.agentId || adapter.isAuxiliary(transcript)) return null;
  const newest = transcript.messages.at(-1);
  const prompt = newest && newTurnPrompt(transcript.messages, [newest], adapter);
  if (!prompt) return null;
  const text = redact(prompt);

  const [s] = await db
    .select({ orgId: session.orgId, currentTaskId: session.currentTaskId })
    .from(session)
    .where(and(eq(session.harness, adapter.id), eq(session.externalSessionId, ref.sessionId)));
  if (!s?.currentTaskId) return null;
  // A prompt that names an Ambiently task by key has said which task it is. A key that names a
  // work item in a connected Jira project, or no task at all, has not: people mention other work
  // while they work, and the question is still asked.
  if ((await namedTasks(db, s.orgId, keysIn(text))).length) return null;
  const [[o], [current]] = await Promise.all([
    db.select({ killSwitch: org.killSwitch, model: org.summarizerModel }).from(org).where(eq(org.id, s.orgId)),
    db.select({ title: task.title, status: task.status, archivedAt: task.archivedAt }).from(task).where(eq(task.id, s.currentTaskId)),
  ]);
  if (!o || o.killSwitch || !current || current.archivedAt || current.status === "deployed") return null;

  if (text.split(/\s+/).length < SHORT_PROMPT_WORDS) return { prompt: text, taskId: s.currentTaskId, verdict: "continue" };

  const model = o.model || cfg.model;
  const recent = await db
    .select({ prompt: turn.promptText })
    .from(turn)
    .where(eq(turn.taskId, s.currentTaskId))
    .orderBy(desc(turn.sequence), desc(turn.startedAt))
    .limit(3);
  const digest = [
    `Current task: ${current.title}`,
    "Its recent prompts, oldest first:",
    ...recent.reverse().map((r) => `- ${cut(r.prompt ?? "(hidden)", 300)}`),
    `New prompt: ${cut(text, 600)}`,
  ].join("\n");

  const started = performance.now();
  try {
    const same = await ask(cfg, model, digest);
    metrics.segmentations.inc(1, { outcome: same === null ? "invalid" : same ? "continue" : "new" });
    return same === null ? null : { prompt: text, taskId: s.currentTaskId, verdict: same ? "continue" : "new" };
  } catch {
    metrics.segmentations.inc(1, { outcome: "error" });
    return null;
  } finally {
    metrics.segmentationSeconds.inc((performance.now() - started) / 1000);
  }
}

async function ask(cfg: ModelConfig, model: string, digest: string): Promise<boolean | null> {
  const reply = await chatCompletion(cfg, { model, system: SYSTEM, user: digest, maxTokens: 20, purpose: "segmenter", timeoutMs: TIMEOUT_MS });
  const m = /"same_task"\s*:\s*(true|false)/.exec(reply.text);
  return m ? m[1] === "true" : null;
}
