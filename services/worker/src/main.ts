// The worker process: wires the settings to the consumer and its three background jobs
// (summaries, retention, metrics) and stops them together.
import { createDb } from "@ambient/db";
import { Redis } from "ioredis";
import { loadConfig } from "./config";
import { GROUP, runConsumer } from "./consumer";
import { collectDatabase, collectQueue, metrics, serveMetrics } from "./metrics";
import { payloadStorage } from "./payload-vault";
import { sweepRetention } from "./retention";
import { sweepSummaries } from "./summarizer";

const config = loadConfig();
// --drain: process what is on the stream and exit (scripts and CI). No background jobs.
const drain = process.argv.includes("--drain");
const { db, client } = createDb();
const redis = new Redis(config.redisUrl);
const storage = payloadStorage(db, config.payloads);
const abort = new AbortController();
const stops: (() => void)[] = [];

/** Runs a job now and then on an interval, logging rather than failing when it throws. */
function every(ms: number, name: string, job: () => Promise<unknown>, immediately = false): void {
  const run = () => void job().catch((err) => console.error(`[${name}]`, err instanceof Error ? err.message : err));
  const timer = setInterval(run, ms);
  stops.push(() => clearInterval(timer));
  if (immediately) run();
}

if (!drain) {
  const { summarizer } = config;
  if (summarizer) every(15_000, "summarizer", () => sweepSummaries(db, summarizer));

  // Every step of retention deletes what is already past its date, so several workers doing it at once is harmless.
  every(60 * 60_000, "retention", async () => {
    const removed = await sweepRetention(db, storage.vault);
    for (const [kind, n] of Object.entries(removed)) metrics.retention.inc(n, { kind });
    if (Object.values(removed).some(Boolean)) console.log("[retention]", removed);
  }, true);

  if (config.metricsPort) {
    // Prometheus scrapes this. It reads the queue on a connection of its own: the consumer's is
    // held by a blocking read for seconds at a time.
    const queue = redis.duplicate();
    const server = serveMetrics(config.metricsPort, () => Promise.all([collectQueue(queue, config.stream, GROUP), collectDatabase(db)]).then(() => {}));
    stops.push(() => {
      server.close();
      queue.disconnect();
    });
  }
}

for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => abort.abort());

console.log(`[worker] consuming ${config.stream}; summarizer ${config.summarizer ? "on" : "off (first-prompt titles)"}; payloads ${storage.vault ? "stored" : "not stored"}`);
const stats = await runConsumer(db, redis, {
  stream: config.stream, signal: abort.signal, drain, storage, systemUserId: config.systemUserId, keepStaged: config.keepStaged,
});
console.log("[worker] stopped", stats);
for (const stop of stops) stop();
redis.disconnect();
await client.end();
