import { createDb } from "@ambient/db";
import { Redis } from "ioredis";
import { runConsumer, STREAM } from "./consumer";
import { summarizerConfigFromEnv, sweepSummaries } from "./summarizer";

const { db, client } = createDb();
const redis = new Redis(process.env.AMBIENT_REDIS_URL ?? "redis://localhost:6379");
const abort = new AbortController();

const summarizer = summarizerConfigFromEnv();
const sweep = summarizer
  ? setInterval(() => void sweepSummaries(db, summarizer).catch((err) => console.error("[summarizer]", err)), 15_000)
  : null;

for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => abort.abort());

console.log(`[worker] consuming ${STREAM}; summarizer ${summarizer ? "on" : "off (first-prompt titles)"}`);
// --drain: process what is on the stream and exit (scripts and CI).
const stats = await runConsumer(db, redis, { signal: abort.signal, drain: process.argv.includes("--drain") });
console.log("[worker] stopped", stats);
if (sweep) clearInterval(sweep);
redis.disconnect();
await client.end();
