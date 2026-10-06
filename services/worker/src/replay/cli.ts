// Pushes scripted sessions onto the Redis Stream, exactly where the LiteLLM callback writes, so the
// worker and board can be exercised without a model provider.
//   pnpm replay                    all scenarios
//   pnpm replay flakyLoginTest     one scenario
//   pnpm replay --pace 400         milliseconds between calls, to watch the board move
//   pnpm replay --via-proxy http://localhost:4000 [--no-stream]
//                                  send the requests through a running dev proxy instead (router/dev-proxy.sh)
import { Redis } from "ioredis";
import { loadConfig } from "../config";
import type { CallRecord } from "../record";
import { SCENARIOS, type ScenarioName } from "./scenarios";
import { shiftRecords } from "./sim";

const args = process.argv.slice(2);
const paceAt = args.indexOf("--pace");
const pace = paceAt >= 0 ? Number(args.splice(paceAt, 2)[1]) : 0;
const proxyAt = args.indexOf("--via-proxy");
const proxy = proxyAt >= 0 ? args.splice(proxyAt, 2)[1].replace(/\/$/, "") : null;
const noStream = args.includes("--no-stream") && args.splice(args.indexOf("--no-stream"), 1).length > 0;
const names = (args.length ? args : Object.keys(SCENARIOS)) as ScenarioName[];
for (const n of names) if (!(n in SCENARIOS)) throw new Error(`unknown scenario ${n}; have ${Object.keys(SCENARIOS).join(", ")}`);

/** Sends the scripted request through a running proxy, as the harness would, using the dev keys. */
async function viaProxy(record: CallRecord) {
  const request = { ...(record.payload!.request as object), ...(noStream ? { stream: false } : {}) };
  const shared: Record<string, string> = { "ambient-work-enrollment": "sk-dev-enroll", "ambient-work-system": "sk-dev-system" };
  const key = shared[record.litellm_user_id ?? ""] ?? `sk-dev-${record.litellm_user_id?.replace("user-", "") ?? "unknown"}`;
  const res = await fetch(`${proxy}${record.route}`, {
    method: "POST",
    headers: { ...record.headers, "content-type": "application/json", authorization: `Bearer ${key}`, "x-api-key": key },
    body: JSON.stringify(request),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${record.route} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
}

const { redisUrl, stream: STREAM } = loadConfig();
const redis = new Redis(redisUrl, { lazyConnect: true });
let sent = 0;
for (const [i, name] of names.entries()) {
  // Stagger scenarios so the board shows a spread of "last activity" times.
  const end = new Date(Date.now() - (names.length - 1 - i) * 7 * 60_000);
  for (const record of shiftRecords(SCENARIOS[name](), end)) {
    if (proxy) await viaProxy(record);
    else await redis.xadd(STREAM, "*", "data", JSON.stringify(record));
    sent++;
    if (pace) await new Promise((r) => setTimeout(r, pace));
  }
  console.log(`replayed ${name}`);
}
console.log(proxy ? `${sent} requests through ${proxy}` : `${sent} call records on ${STREAM}`);
redis.disconnect();
