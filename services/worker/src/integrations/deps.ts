// The types every part of the integrations shares, kept apart so that no module has to import
// another just for a type (connections, events and the registry would otherwise import each other).
import type { pmsConnection, pmsContainer, PmsTool } from "@ambiently/db";
import type { ModelConfig } from "../config";
import type { KeyRing } from "../payload-crypto";
import type { FakeRegistry } from "./fake";
import type { OAuthApps } from "./oauth";

export type ConnectionRow = typeof pmsConnection.$inferSelect;
export type ContainerRow = typeof pmsContainer.$inferSelect;

/** What is noted of an event given up on: where it came from and why, never what it said. */
export interface DroppedToolEvent {
  orgId: string;
  connectionId: string;
  tool: PmsTool;
  kind: string;
  error: string;
}

export interface IntegrationDeps {
  /** Opens sealed credentials and secrets. Null stores them marked plain (development without a master key). */
  keys: KeyRing | null;
  /** When set, every connection is served by a fake of its tool. */
  fakes?: FakeRegistry | null;
  /** The product's own model access, for title candidates. Without it that step is skipped. */
  model?: ModelConfig | null;
  /** Ambiently's OAuth apps for Jira and monday.com: connections authorized through them refresh their tokens with these. */
  oauth?: OAuthApps;
  /** Where the tools deliver webhooks, when not at the dashboard's address (AMBIENT_WEBHOOK_URL). */
  webhookBaseUrl?: string | null;
  /** Where the dashboard is reached from outside: what the links written into tools point at. */
  dashboardUrl: string;
  /** How the real adapters reach the tools; tests pass one that replays recorded responses. Defaults to the global fetch. */
  fetch?: typeof fetch;
  /** The language labels are asked for in (Jira returns them in its credential's own language otherwise). Defaults to en-US. */
  language?: string;
  /** Told of a tool event given up on, so the loss is seen and not only counted. */
  setAside?: (note: DroppedToolEvent) => Promise<unknown>;
}
