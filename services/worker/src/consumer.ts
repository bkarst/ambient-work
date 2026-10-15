// Redis Streams consumer (spec § System architecture: a queue between capture and processing).
// At-least-once delivery; the engine is idempotent on the call id, so redelivery is safe.
import type { Db } from "@ambiently/db";
import type { Redis } from "ioredis";
import { DEFAULT_STREAM, type ModelConfig } from "./config";
import { processAndStore } from "./engine";
import { metrics } from "./metrics";
import { loadStaged, type PayloadStorage } from "./payload-vault";
import { callRecordSchema } from "./record";
import { Pointers } from "./storage";

export const GROUP = "ambient-workers";
const MAX_DELIVERIES = 5;
const CLAIM_IDLE_MS = 60_000;

type Entry = [id: string, fields: string[]];

export interface ConsumerStats {
  processed: number;
  duplicates: number;
  failed: number;
  dead: number;
}

export interface RunOptions {
  stream?: string;
  consumer?: string;
  signal?: AbortSignal;
  /** Stop once the stream has nothing new and nothing pending (replays and tests). */
  drain?: boolean;
  blockMs?: number;
  claimIdleMs?: number;
  /** Where staged bodies are read from, and where durable payloads go. */
  storage?: PayloadStorage;
  /** LiteLLM user id of the product's own key. */
  systemUserId?: string;
  /** LiteLLM user id of the org's enrollment token. */
  enrollmentUserId?: string;
  /** Development only: leave the staged full bodies in place after processing. */
  keepStaged?: boolean;
  /** The product's own model access, for judging whether a prompt continues the current task; off without it. */
  model?: ModelConfig | null;
}

/** What handling one entry needs, the same for every entry of a run. */
interface Run {
  db: Db;
  redis: Redis;
  stream: string;
  consumer: string;
  stats: ConsumerStats;
  storage: PayloadStorage;
  opts: RunOptions;
}

export async function ensureGroup(redis: Redis, stream = DEFAULT_STREAM): Promise<void> {
  try {
    await redis.xgroup("CREATE", stream, GROUP, "0", "MKSTREAM");
  } catch (err) {
    if (!String(err).includes("BUSYGROUP")) throw err;
  }
}

function field(fields: string[], name: string): string | null {
  for (let i = 0; i < fields.length; i += 2) if (fields[i] === name) return fields[i + 1];
  return null;
}

async function handle(run: Run, [id, fields]: Entry): Promise<void> {
  const { db, redis, stream, stats, storage } = run;
  try {
    const started = performance.now();
    const record = callRecordSchema.parse(JSON.parse(field(fields, "data") ?? "null"));
    const payload = await loadStaged(storage.pointers, record);
    const result = await processAndStore(db, record, payload, { payloads: storage.vault, systemUserId: run.opts.systemUserId, enrollmentUserId: run.opts.enrollmentUserId, model: run.opts.model });
    if (result.duplicate) stats.duplicates++;
    else stats.processed++;
    await redis.xack(stream, GROUP, id);
    metrics.calls.inc(1, { result: result.duplicate ? "duplicate" : result.paused ? "paused" : result.overhead ? "overhead" : "processed" });
    metrics.processSeconds.inc((performance.now() - started) / 1000);
    if (!result.duplicate) (result.overhead ? metrics.overheadCost : metrics.routedCost).inc(record.cost);
    // The staged copy has served its purpose once the call is committed and its payload written.
    // If this fails the copy is an orphan, and the retention sweep removes it.
    if (record.payload_ref && !run.opts.keepStaged) {
      await storage.pointers.remove(record.payload_ref).catch((err: unknown) => console.error(`[worker] could not remove ${record.payload_ref}:`, err instanceof Error ? err.message : err));
    }
  } catch (err) {
    stats.failed++;
    metrics.calls.inc(1, { result: "failed" });
    console.error(`[worker] ${id} failed:`, err instanceof Error ? err.message : err);
    // Left pending; reclaimed below and retried, then parked on the dead-letter stream.
  }
}

/** Retries entries another consumer (or an earlier attempt) left pending, and parks poison ones. */
async function reclaim(run: Run, idleMs: number) {
  const { redis, stream, consumer, stats } = run;
  const pending = (await redis.xpending(stream, GROUP, "IDLE", idleMs, "-", "+", 50)) as [string, string, number, number][];
  for (const [id, , , deliveries] of pending) {
    const claimed = (await redis.xclaim(stream, GROUP, consumer, idleMs, id)) as Entry[];
    if (!claimed.length) continue;
    if (deliveries >= MAX_DELIVERIES) {
      await redis.xadd(`${stream}:dead`, "*", ...claimed[0][1]);
      await redis.xack(stream, GROUP, id);
      stats.dead++;
      metrics.calls.inc(1, { result: "dead" });
    } else {
      await handle(run, claimed[0]);
    }
  }
}

export async function runConsumer(db: Db, redis: Redis, opts: RunOptions = {}): Promise<ConsumerStats> {
  const run: Run = {
    db, redis, opts,
    stream: opts.stream ?? DEFAULT_STREAM,
    consumer: opts.consumer ?? `worker-${process.pid}`,
    stats: { processed: 0, duplicates: 0, failed: 0, dead: 0 },
    storage: opts.storage ?? { pointers: new Pointers(), vault: null, keys: null },
  };
  await ensureGroup(redis, run.stream);

  while (!opts.signal?.aborted) {
    await reclaim(run, opts.claimIdleMs ?? CLAIM_IDLE_MS);
    const res = (await redis.xreadgroup(
      "GROUP", GROUP, run.consumer, "COUNT", 50, "BLOCK", opts.drain ? 1 : (opts.blockMs ?? 5000), "STREAMS", run.stream, ">",
    )) as [string, Entry[]][] | null;
    const entries = res?.[0]?.[1] ?? [];
    // In order: a session's calls must be parsed in the order they finished.
    for (const entry of entries) await handle(run, entry);
    if (opts.drain && !entries.length) break;
  }
  return run.stats;
}
