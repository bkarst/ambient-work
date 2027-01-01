// The worker's settings, read from the environment once at start. Nothing else in the worker
// reads process.env, which the package scripts fill from config.env (committed) and .env (secrets, which
// wins). Names are prefixed AMBIENT_ because LiteLLM loads the same .env file and takes bare names such
// as DATABASE_URL or AWS_* for itself.
import { resolve } from "node:path";
import type { OAuthApps } from "./integrations/oauth";
import { z } from "zod";

const optional = z.string().trim().optional().transform((v) => v || undefined);

const schema = z.object({
  AMBIENT_REDIS_URL: optional,
  AMBIENT_STREAM: optional,
  AMBIENT_PAYLOAD_DIR: optional,
  AMBIENT_PAYLOAD_S3: optional,
  AMBIENT_S3_ENDPOINT: optional,
  AMBIENT_S3_REGION: optional,
  AMBIENT_S3_ACCESS_KEY_ID: optional,
  AMBIENT_S3_SECRET_ACCESS_KEY: optional,
  AMBIENT_PAYLOAD_MASTER_KEY: optional,
  AMBIENT_KEEP_STAGED: optional,
  AMBIENT_WORKER_METRICS_PORT: optional,
  AMBIENT_SYSTEM_USER_ID: optional,
  AMBIENT_ENROLLMENT_USER_ID: optional,
  AMBIENT_PROXY_URL: optional,
  AMBIENT_SYSTEM_KEY: optional,
  AMBIENT_SUMMARIZER_MODEL: optional,
  AMBIENT_DASHBOARD_URL: optional,
  AMBIENT_WEBHOOK_URL: optional,
  AMBIENT_PMS_FAKE: optional,
  AMBIENT_JIRA_CLIENT_ID: optional,
  AMBIENT_JIRA_CLIENT_SECRET: optional,
  AMBIENT_MONDAY_CLIENT_ID: optional,
  AMBIENT_MONDAY_CLIENT_SECRET: optional,
  // An empty value is meaningful here (send no reasoning setting), so it is not folded into "unset".
  AMBIENT_SUMMARIZER_REASONING_EFFORT: z.string().trim().optional(),
});

export interface S3Config {
  endpoint?: string;
  region: string;
  accessKeyId?: string;
  secretAccessKey?: string;
}

/** The product's own model access, through the proxy under the system key: summaries and task segmentation (model.ts). */
export interface ModelConfig {
  proxyUrl: string;
  apiKey: string;
  /** Fallback when the org has not chosen a model. */
  model: string;
  /**
   * Sent as `reasoning_effort`; unless set, "none" ("minimal" for Muse, which rejects "none"), and an
   * empty string leaves the parameter out. A reasoning model otherwise spends the whole output limit
   * thinking and the summary comes back cut off.
   */
  reasoningEffort?: string;
  fetch?: typeof fetch;
}

export interface Config {
  redisUrl: string;
  /** Redis Stream the callback writes call records to. */
  stream: string;
  /** Where payloads go: a bucket (`s3://bucket/prefix`) wins over a directory. Neither means none are kept. */
  payloads: { bucket?: string; dir?: string; s3: S3Config; masterKey?: string };
  /** Development only: leave the staged full bodies in place after processing, to study a capture. */
  keepStaged: boolean;
  /** 0 serves no metrics. */
  metricsPort: number;
  /** LiteLLM user id of the product's own key. Only its calls can be overhead. */
  systemUserId: string;
  /** LiteLLM user id of the org's enrollment token: the one key every plan user's harness sends. */
  enrollmentUserId: string;
  /** Null while no proxy URL and system key are set: cards then keep their first prompt as the title, and branch and timing segment. */
  model: ModelConfig | null;
  /** The proxy's price map, for model requests that never pass through it (hook-captured sessions). Null without a proxy URL. */
  priceMapUrl: string | null;
  /** Where the dashboard is reached from outside: the links written into Jira, monday.com and GitHub point into it. */
  dashboardUrl: string;
  /** Where the tools deliver webhooks, when not at the dashboard's own address (a tunnel in development). */
  webhookUrl: string | null;
  /** Development only: every connected tool is an in-process fake (integrations/fake.ts), so the dashboard can be tried against one. */
  pmsFake: boolean;
  /** Ambiently's OAuth apps for Jira and monday.com: the worker refreshes connections' tokens with them. */
  oauth: OAuthApps;
}

export const DEFAULT_STREAM = "ambient:calls";
export const DEFAULT_SYSTEM_USER_ID = "ambient-work-system";
export const DEFAULT_ENROLLMENT_USER_ID = "ambient-work-enrollment";
/** The summarizer's model when neither the org nor AMBIENT_SUMMARIZER_MODEL names one, as the proxy names it. */
export const DEFAULT_SUMMARIZER_MODEL = "muse-spark-1.3-contributor";

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const e = schema.parse(env);
  return {
    redisUrl: e.AMBIENT_REDIS_URL ?? "redis://localhost:6379",
    stream: e.AMBIENT_STREAM ?? DEFAULT_STREAM,
    payloads: {
      bucket: e.AMBIENT_PAYLOAD_S3,
      // A relative path starts at the repository root, as in the callback's settings.py: the two must agree.
      dir: e.AMBIENT_PAYLOAD_DIR && resolve(import.meta.dirname, "../../..", e.AMBIENT_PAYLOAD_DIR),
      s3: { endpoint: e.AMBIENT_S3_ENDPOINT, region: e.AMBIENT_S3_REGION ?? "us-east-1", accessKeyId: e.AMBIENT_S3_ACCESS_KEY_ID, secretAccessKey: e.AMBIENT_S3_SECRET_ACCESS_KEY },
      masterKey: e.AMBIENT_PAYLOAD_MASTER_KEY,
    },
    keepStaged: e.AMBIENT_KEEP_STAGED === "1",
    metricsPort: Number(e.AMBIENT_WORKER_METRICS_PORT) || 0,
    systemUserId: e.AMBIENT_SYSTEM_USER_ID ?? DEFAULT_SYSTEM_USER_ID,
    enrollmentUserId: e.AMBIENT_ENROLLMENT_USER_ID ?? DEFAULT_ENROLLMENT_USER_ID,
    model:
      e.AMBIENT_PROXY_URL && e.AMBIENT_SYSTEM_KEY
        ? { proxyUrl: e.AMBIENT_PROXY_URL, apiKey: e.AMBIENT_SYSTEM_KEY, model: e.AMBIENT_SUMMARIZER_MODEL ?? DEFAULT_SUMMARIZER_MODEL, reasoningEffort: e.AMBIENT_SUMMARIZER_REASONING_EFFORT }
        : null,
    priceMapUrl: e.AMBIENT_PROXY_URL ? `${e.AMBIENT_PROXY_URL.replace(/\/+$/, "")}/public/litellm_model_cost_map` : null,
    dashboardUrl: (e.AMBIENT_DASHBOARD_URL ?? "http://localhost:4100").replace(/\/+$/, ""),
    webhookUrl: e.AMBIENT_WEBHOOK_URL ? e.AMBIENT_WEBHOOK_URL.replace(/\/+$/, "") : null,
    pmsFake: e.AMBIENT_PMS_FAKE === "1",
    oauth: {
      jira: e.AMBIENT_JIRA_CLIENT_ID && e.AMBIENT_JIRA_CLIENT_SECRET ? { clientId: e.AMBIENT_JIRA_CLIENT_ID, clientSecret: e.AMBIENT_JIRA_CLIENT_SECRET } : null,
      monday: e.AMBIENT_MONDAY_CLIENT_ID && e.AMBIENT_MONDAY_CLIENT_SECRET ? { clientId: e.AMBIENT_MONDAY_CLIENT_ID, clientSecret: e.AMBIENT_MONDAY_CLIENT_SECRET } : null,
    },
  };
}
