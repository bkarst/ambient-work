// Prometheus metrics for the worker (spec § Non-functional requirements, Operability): queue lag,
// dead-lettered records, summarizer latency and spend. The text format is simple enough to write
// by hand, so there is no client library behind this.
import { createServer, type Server } from "node:http";
import { org, task, type Db } from "@ambiently/db";
import { and, eq, isNotNull, lte, sql } from "drizzle-orm";
import type { Redis } from "ioredis";

type Labels = Record<string, string>;

class Metric {
  private readonly values = new Map<string, number>();
  constructor(readonly name: string, readonly type: "counter" | "gauge", readonly help: string) {}

  private key(labels: Labels): string {
    const parts = Object.entries(labels).map(([k, v]) => `${k}="${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`);
    return parts.length ? `{${parts.join(",")}}` : "";
  }

  inc(by = 1, labels: Labels = {}): void {
    const k = this.key(labels);
    this.values.set(k, (this.values.get(k) ?? 0) + by);
  }

  set(value: number, labels: Labels = {}): void {
    this.values.set(this.key(labels), value);
  }

  render(): string {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} ${this.type}`];
    // A counter nobody has touched still reports 0, so a rate over it is defined from the first scrape.
    if (!this.values.size) lines.push(`${this.name} 0`);
    for (const [labels, value] of this.values) lines.push(`${this.name}${labels} ${value}`);
    return lines.join("\n");
  }
}

const all: Metric[] = [];
const counter = (name: string, help: string) => all[all.push(new Metric(name, "counter", help)) - 1];
const gauge = (name: string, help: string) => all[all.push(new Metric(name, "gauge", help)) - 1];

export const metrics = {
  calls: counter("ambient_worker_calls_total", "Call records taken off the stream, by what became of them."),
  processSeconds: counter("ambient_worker_call_process_seconds_total", "Time spent processing call records."),
  routedCost: counter("ambient_routed_cost_dollars_total", "Estimated cost of the harness traffic recorded."),
  overheadCost: counter("ambient_overhead_cost_dollars_total", "Estimated cost of the product's own model calls."),
  summaries: counter("ambient_summarizer_requests_total", "Requests to the summarizer model, by outcome."),
  summarySeconds: counter("ambient_summarizer_request_seconds_total", "Time spent waiting for the summarizer model."),
  summaryTokens: counter("ambient_summarizer_tokens_total", "Tokens the summarizer used."),
  segmentations: counter("ambient_segmenter_requests_total", "Requests asking the model whether a prompt continues the current task, by outcome."),
  segmentationSeconds: counter("ambient_segmenter_request_seconds_total", "Time spent waiting for the segmenter model."),
  summaryCost: counter("ambient_summarizer_cost_dollars_total", "What the summarizer cost, as the proxy priced it."),
  retention: counter("ambient_retention_removed_total", "What the retention sweep removed, by kind."),
  hookEvents: counter("ambient_hook_events_total", "Hook events from sessions the router never sees, by what became of them."),
  streamLength: gauge("ambient_stream_length", "Call records on the stream, processed or not."),
  streamWaiting: gauge("ambient_stream_waiting", "Call records not yet processed: undelivered plus delivered and unacknowledged."),
  streamLag: gauge("ambient_stream_oldest_waiting_seconds", "Age of the oldest call record not yet processed."),
  deadLetters: gauge("ambient_stream_dead_letters", "Call records parked after repeated failures."),
  summariesDue: gauge("ambient_summaries_due", "Tasks whose summary is due and not yet written."),
  killSwitch: gauge("ambient_kill_switch_orgs", "Orgs whose kill switch is on."),
  up: gauge("ambient_worker_up", "1 while the worker is running."),
};
metrics.up.set(1);

export function renderMetrics(): string {
  return `${all.map((m) => m.render()).join("\n")}\n`;
}

const idMillis = (id: string) => Number(id.split("-")[0]);

/** Reads the state of the queue. Uses its own connection: the consumer's is held by a blocking read. */
export async function collectQueue(redis: Redis, stream: string, group: string, now = Date.now()): Promise<void> {
  metrics.streamLength.set(await redis.xlen(stream));
  metrics.deadLetters.set(await redis.xlen(`${stream}:dead`));
  const groups = (await redis.xinfo("GROUPS", stream).catch(() => [])) as unknown[][];
  const info = groups.map((g) => Object.fromEntries(g.flatMap((v, i) => (i % 2 ? [] : [[String(v), g[i + 1]]])))).find((g) => g.name === group);
  if (!info) {
    metrics.streamWaiting.set(await redis.xlen(stream));
    return;
  }
  const pending = Number(info.pending ?? 0);
  const undelivered = Number(info.lag ?? 0);
  metrics.streamWaiting.set(pending + undelivered);
  const ages: number[] = [];
  if (pending) {
    const [, oldest] = (await redis.xpending(stream, group)) as [number, string | null, string | null, unknown];
    if (oldest) ages.push(now - idMillis(oldest));
  }
  if (undelivered) {
    const next = (await redis.xrange(stream, `(${String(info["last-delivered-id"])}`, "+", "COUNT", 1)) as [string, string[]][];
    if (next.length) ages.push(now - idMillis(next[0][0]));
  }
  metrics.streamLag.set(Math.max(0, ...ages) / 1000);
}

export async function collectDatabase(db: Db, now = new Date()): Promise<void> {
  const [due] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(task)
    .where(and(isNotNull(task.summaryDueAt), lte(task.summaryDueAt, now)));
  metrics.summariesDue.set(due.n);
  metrics.killSwitch.set(await db.$count(org, eq(org.killSwitch, true)));
}

/** Serves /metrics. `collect` refreshes the gauges before each scrape; if it fails the counters are still served. */
export function serveMetrics(port: number, collect: () => Promise<void>): Server {
  return createServer((req, res) => {
    if (req.url?.split("?")[0] !== "/metrics") {
      res.writeHead(404).end();
      return;
    }
    void collect()
      .catch((err) => console.error("[metrics]", err instanceof Error ? err.message : err))
      .then(() => res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" }).end(renderMetrics()));
  }).listen(port);
}
