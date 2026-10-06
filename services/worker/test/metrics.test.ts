import { afterAll, describe, expect, it } from "vitest";
import { metrics, renderMetrics, serveMetrics } from "../src/metrics";

describe("worker metrics", () => {
  const server = serveMetrics(0, async () => {
    metrics.streamLag.set(12.5);
  });
  afterAll(() => void server.close());

  it("serves counters and gauges in the Prometheus text format", async () => {
    metrics.calls.inc(1, { result: "processed" });
    metrics.calls.inc(2, { result: "dead" });
    metrics.summaryCost.inc(0.0004);
    const { port } = server.address() as { port: number };
    const res = await fetch(`http://127.0.0.1:${port}/metrics`);
    expect(res.headers.get("content-type")).toContain("text/plain");
    const text = await res.text();
    expect(text).toContain("# TYPE ambient_worker_calls_total counter");
    expect(text).toMatch(/^ambient_worker_calls_total\{result="dead"\} 2$/m);
    expect(text).toMatch(/^ambient_stream_oldest_waiting_seconds 12\.5$/m);
    expect(text).toMatch(/^ambient_summarizer_cost_dollars_total 0\.0004$/m);
    // Untouched counters report 0 rather than nothing.
    expect(text).toMatch(/^ambient_summarizer_tokens_total 0$/m);
    expect((await fetch(`http://127.0.0.1:${port}/other`)).status).toBe(404);
  });

  it("still serves what it has when a gauge cannot be read", async () => {
    const broken = serveMetrics(0, async () => {
      throw new Error("redis down");
    });
    const { port } = broken.address() as { port: number };
    const res = await fetch(`http://127.0.0.1:${port}/metrics`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(renderMetrics());
    broken.close();
  });
});
