// The worker process: wires the settings to the consumer and its three background jobs
// (summaries, retention, metrics) and stops them together.
import { createDb, org } from "@ambiently/db";
import { Redis } from "ioredis";
import { loadConfig } from "./config";
import { GROUP, runConsumer } from "./consumer";
import { processHookEvents, type DroppedHookEvents } from "./hooks";
import { FakeRegistry, pollConnections, processToolEvents, refreshToolWebhooks, seedFakes, sweepCreatedContainers, sweepPush, sweepAssociations, sweepLinkWrites, type DroppedToolEvent, type IntegrationDeps } from "./integrations";
import { collectDatabase, collectQueue, metrics, serveMetrics } from "./metrics";
import { payloadStorage } from "./payload-vault";
import { Prices } from "./pricing";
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
  const { model } = config;
  if (model) every(15_000, "summarizer", () => sweepSummaries(db, model));

  // Sessions the router never sees (remote control), as their hook events come in through the dashboard.
  // A session given up on is noted beside the call records set aside, on a connection of its own:
  // the consumer's is held by a blocking read.
  const prices = new Prices(config.priceMapUrl);
  const notes = redis.duplicate();
  stops.push(() => notes.disconnect());
  const setAside = (note: DroppedHookEvents) => notes.xadd(`${config.stream}:dead`, "*", "hooks", JSON.stringify({ ...note, at: new Date().toISOString() }));
  every(2000, "hooks", () => processHookEvents(db, { prices, model, setAside }));

  // Jira, monday.com and GitHub (spec/pms-integration.md): changes from the tools, the association
  // step, the links written back, and polling as the backstop for webhooks. A tool event given up
  // on is noted beside the call records set aside, like a hook session.
  const fakes = config.pmsFake ? new FakeRegistry() : null;
  if (fakes) seedFakes(fakes);
  const integrations: IntegrationDeps = {
    keys: storage.keys, fakes, model, dashboardUrl: config.dashboardUrl, webhookBaseUrl: config.webhookUrl, oauth: config.oauth,
    setAside: (note: DroppedToolEvent) => notes.xadd(`${config.stream}:dead`, "*", "pms", JSON.stringify({ ...note, at: new Date().toISOString() })),
  };
  every(2000, "tool-events", () => processToolEvents(db, integrations));
  every(10_000, "associations", () => sweepAssociations(db, integrations));
  every(30_000, "link-writes", () => sweepLinkWrites(db, integrations));
  // Push mode: items for settled tasks with none, after the association step has looked (integrations/push.ts).
  every(30_000, "push", () => sweepPush(db, integrations));
  every(5 * 60_000, "polling", () => pollConnections(db, integrations), true);
  every(24 * 60 * 60_000, "webhook-refresh", () => refreshToolWebhooks(db, integrations), true);
  // A Jira project or monday.com board for each repository, where a connection asks for it (integrations/created.ts).
  every(60_000, "created-containers", () => sweepCreatedContainers(db, integrations), true);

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

// A fresh deployment has no org until someone finishes the first-run steps in the dashboard.
// Nothing is consumed before then, so the call records that arrive meanwhile wait on the stream
// instead of failing and being parked.
if (!drain) {
  for (let told = false; !abort.signal.aborted && (await db.$count(org)) === 0; told = true) {
    if (!told) console.log("[worker] waiting for the first-run setup in the dashboard; call records are kept until then");
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
}

console.log(
  `[worker] consuming ${config.stream}; summarizer ${config.model ? "on" : "off (first-prompt titles)"}; segmentation by ${config.model ? "prompt meaning" : "branch and timing"}; payloads ${storage.vault ? "stored" : "not stored"}; integrations ${config.pmsFake ? "on fakes" : "on"}`,
);
const stats = await runConsumer(db, redis, {
  stream: config.stream, signal: abort.signal, drain, storage, systemUserId: config.systemUserId, enrollmentUserId: config.enrollmentUserId, keepStaged: config.keepStaged,
  model: config.model,
});
console.log("[worker] stopped", stats);
for (const stop of stops) stop();
redis.disconnect();
await client.end();
