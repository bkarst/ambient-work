// A receiver for webhook deliveries during a capture session (spec/pms-integration.md §
// Verification strategy, stage 1). It records each delivery exactly as it arrived (method, path,
// query, headers, raw body) and answers at once; it answers monday.com's challenge by echoing it.
// It is not the dashboard: put a tunnel in front of this, never in front of a development
// dashboard, whose sign-in lets anyone pick any user.
//
//   CAPTURE_RAW_DIR=<outside the repository> pnpm exec tsx test/capture/receiver.ts [port]
//
// Deliveries go to <CAPTURE_RAW_DIR>/deliveries.ndjson, unredacted; `webhooks.ts` redacts them
// into fixtures.
import { appendFileSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const port = Number(process.argv[2] ?? 8787);
const dir = process.env.CAPTURE_RAW_DIR;
if (!dir) throw new Error("set CAPTURE_RAW_DIR to a directory outside the repository");
mkdirSync(dir, { recursive: true });
const out = join(dir, "deliveries.ndjson");

createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url ?? "/", "http://receiver");
    const delivery = { receivedAt: new Date().toISOString(), method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, rawBody };
    appendFileSync(out, JSON.stringify(delivery) + "\n");
    let challenge: string | undefined;
    try {
      challenge = (JSON.parse(rawBody) as { challenge?: string }).challenge;
    } catch {
      // not JSON
    }
    console.log(`${delivery.receivedAt} ${req.method} ${url.pathname} ${rawBody.length}B${challenge ? " (challenge)" : ""}`);
    res.writeHead(200, { "content-type": "application/json" }).end(challenge ? JSON.stringify({ challenge }) : "{}");
  });
}).listen(port, "127.0.0.1", () => console.log(`receiver listening on 127.0.0.1:${port}, writing ${out}`));
