// Redis Streams consumer (spec § System architecture: a queue between capture and processing).
// At-least-once delivery; the engine is idempotent on the call id, so redelivery is safe.
import type { Db } from "@ambient/db";
import type { Redis } from "ioredis";
import { processCall } from "./engine";
import { loadPayload } from "./payload-store";
import { callRecordSchema } from "./record";

export const STREAM = process.env.AMBIENT_STREAM ?? "ambient:calls";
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

export async function ensureGroup(redis: Redis, stream = STREAM): Promise<void> {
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

async function handle(db: Db, redis: Redis, stream: string, [id, fields]: Entry, stats: ConsumerStats): Promise<void> {
  try {
    const record = callRecordSchema.parse(JSON.parse(field(fields, "data") ?? "null"));
    const result = await processCall(db, record, await loadPayload(record));
    if (result.duplicate) stats.duplicates++;
    else stats.processed++;
    await redis.xack(stream, GROUP, id);
  } catch (err) {
    stats.failed++;
    console.error(`[worker] ${id} failed:`, err instanceof Error ? err.message : err);
    // Left pending; reclaimed below and retried, then parked on the dead-letter stream.
  }
}

/** Retries entries another consumer (or an earlier attempt) left pending, and parks poison ones. */
async function reclaim(db: Db, redis: Redis, stream: string, consumer: string, stats: ConsumerStats, idleMs: number) {
  const pending = (await redis.xpending(stream, GROUP, "IDLE", idleMs, "-", "+", 50)) as [string, string, number, number][];
  for (const [id, , , deliveries] of pending) {
    const claimed = (await redis.xclaim(stream, GROUP, consumer, idleMs, id)) as Entry[];
    if (!claimed.length) continue;
    if (deliveries >= MAX_DELIVERIES) {
      await redis.xadd(`${stream}:dead`, "*", ...claimed[0][1]);
      await redis.xack(stream, GROUP, id);
      stats.dead++;
    } else {
      await handle(db, redis, stream, claimed[0], stats);
    }
  }
}

export interface RunOptions {
  stream?: string;
  consumer?: string;
  signal?: AbortSignal;
  /** Stop once the stream has nothing new and nothing pending (replays and tests). */
  drain?: boolean;
  blockMs?: number;
  claimIdleMs?: number;
}

export async function runConsumer(db: Db, redis: Redis, opts: RunOptions = {}): Promise<ConsumerStats> {
  const stream = opts.stream ?? STREAM;
  const consumer = opts.consumer ?? `worker-${process.pid}`;
  const stats: ConsumerStats = { processed: 0, duplicates: 0, failed: 0, dead: 0 };
  await ensureGroup(redis, stream);

  while (!opts.signal?.aborted) {
    await reclaim(db, redis, stream, consumer, stats, opts.claimIdleMs ?? CLAIM_IDLE_MS);
    const res = (await redis.xreadgroup(
      "GROUP", GROUP, consumer, "COUNT", 50, "BLOCK", opts.drain ? 1 : (opts.blockMs ?? 5000), "STREAMS", stream, ">",
    )) as [string, Entry[]][] | null;
    const entries = res?.[0]?.[1] ?? [];
    // In order: a session's calls must be parsed in the order they finished.
    for (const entry of entries) await handle(db, redis, stream, entry, stats);
    if (opts.drain && !entries.length) break;
  }
  return stats;
}
