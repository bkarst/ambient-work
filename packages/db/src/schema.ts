// Data model from spec/ambient-work-spec.md § Data model.
// Every table except `org` carries `org_id`.
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { TASK_STATUSES, type Harness, type TaskStatus } from "./constants";

export { TASK_STATUSES, type Harness, type TaskStatus };

export type OrgRole = "owner" | "admin" | "viewer";
export type TeamRole = "admin" | "member" | "viewer";
export type PromptVisibility = "summaries" | "owner" | "team";
export type CostState = "estimated" | "reconciled" | "final";
/** Whose account a harness is signed in to on a plan: Anthropic's for Claude Code, OpenAI's for Codex. */
export type AccountProvider = "anthropic" | "openai";
/** How a session's work reached the product: copies of its model calls through the router, or the harness's own hooks. */
export type CaptureSource = "router" | "hooks";
/** What a hook event reports. `usage` is one model request, read from the harness's local transcript. */
export type HookEventKind = "session_start" | "prompt" | "tool" | "stop" | "session_end" | "usage";
/** Calls the product makes itself; their cost is overhead, kept apart from task cost. */
export type OverheadKind = "summarizer" | "segmenter" | "planning" | "other";
export type SignalKind = "test_run" | "edit" | "commit" | "push" | "pr_opened" | "pr_merged" | "deploy";
export type SignalSource = "transcript" | "hook" | "otel" | "github";
export type LinkMethod = "key" | "branch" | "mcp" | "suggestion" | "auto";
export type TaskEventKind = "status_change" | "edit" | "link" | "unlink" | "merge" | "split" | "created";
export type TaskEventSource = "rule" | "summarizer" | "user" | "github";

export interface AutoStatusRules {
  /** What moves a task to Completed. */
  completedOn: "pr_opened" | "pr_merged";
  /** Whether a passing run limited to a subset of tests reaches Tested. */
  partialTestsReachTested: boolean;
  /** Extra regexes (matched per shell command) that count as a test run. */
  testCommands: string[];
  /** Regexes that count as a production deploy when the command succeeds. */
  deployCommands: string[];
  /** Whether a later-stage external signal resumes automation on a manually locked card. */
  resumeOnExternalSignal: boolean;
}

export const DEFAULT_AUTO_STATUS_RULES: AutoStatusRules = {
  completedOn: "pr_opened",
  partialTestsReachTested: false,
  testCommands: [],
  deployCommands: [],
  resumeOnExternalSignal: false,
};

export interface FieldLocks {
  title?: boolean;
  description?: boolean;
  status?: boolean;
}

export interface AcceptanceCriterion {
  text: string;
  done: boolean;
}

export interface TaskFlags {
  /** Reached Completed or Deployed without a passing test run after the last edit. */
  untested?: boolean;
  /** Only subset test runs have passed since the last edit. */
  partialTests?: boolean;
}

export interface TaskSuggestion {
  title?: string;
  description?: string;
  summaryId: string;
}

/**
 * Per agent, where its resent conversation stood at the last call: how far it has been parsed,
 * and, when that call's payload was stored, what the next call needs in order to store only what
 * it adds (the conversation's raw length, hashes of its large fields, and the payload's pointer).
 */
export type HighWater = Record<
  string,
  { count: number; hash: string; at: string; stored?: { raw: number; stat: Record<string, string>; ptr: string } }
>;

const id = () => uuid("id").primaryKey().default(sql`gen_random_uuid()`);
const ts = (name: string) => timestamp(name, { withTimezone: true });
const money = (name: string) => numeric(name, { precision: 20, scale: 10, mode: "number" });
const tokens = (name: string) => bigint(name, { mode: "number" }).notNull().default(0);

export const org = pgTable("org", {
  id: id(),
  name: text("name").notNull(),
  ssoConfig: jsonb("sso_config"),
  metadataRetentionDays: integer("metadata_retention_days").notNull().default(396),
  payloadRetentionDays: integer("payload_retention_days").notNull().default(30),
  /** The org's payload encryption key, wrapped by the deployment's master key. */
  payloadKey: text("payload_key"),
  /**
   * The kill switch (spec § Testing strategy, Safe rollout). While on, the router is plain
   * pass-through with cost capture: calls are recorded with their tokens and cost and nothing else
   * happens to them. No sessions, turns, tasks, status changes, summaries or stored bodies.
   */
  killSwitch: boolean("kill_switch").notNull().default(false),
  summarizerModel: text("summarizer_model"),
  planningModel: text("planning_model"),
  contractedRates: jsonb("contracted_rates"),
  subscriptionCostPolicy: text("subscription_cost_policy").$type<"spread_seat_fee" | "list_price_covered">(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const team = pgTable(
  "team",
  {
    id: id(),
    orgId: uuid("org_id").notNull().references(() => org.id),
    name: text("name").notNull(),
    keyPrefix: text("key_prefix").notNull(),
    nextTaskSeq: integer("next_task_seq").notNull().default(1),
    litellmTeamId: text("litellm_team_id"),
    idpGroup: text("idp_group"),
    promptVisibility: text("prompt_visibility").$type<PromptVisibility>().notNull().default("summaries"),
    autoStatusRules: jsonb("auto_status_rules").$type<AutoStatusRules>().notNull().default(DEFAULT_AUTO_STATUS_RULES),
    costCenter: text("cost_center"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("team_org_prefix").on(t.orgId, t.keyPrefix),
    uniqueIndex("team_litellm").on(t.orgId, t.litellmTeamId),
  ],
);

/** The repository-to-team map; a task belongs to the team mapped to the repository it happened in. */
export const teamRepo = pgTable(
  "team_repo",
  {
    orgId: uuid("org_id").notNull().references(() => org.id),
    teamId: uuid("team_id").notNull().references(() => team.id),
    repo: text("repo").notNull(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.repo] })],
);

export const billingContainer = pgTable("billing_container", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => org.id),
  teamId: uuid("team_id").notNull().references(() => team.id),
  provider: text("provider").notNull(),
  containerId: text("container_id").notNull(),
  credentialRef: text("credential_ref"),
});

// Named app_user because `user` is reserved in Postgres.
export const user = pgTable(
  "app_user",
  {
    id: id(),
    orgId: uuid("org_id").notNull().references(() => org.id),
    email: text("email").notNull(),
    name: text("name").notNull(),
    scimId: text("scim_id"),
    litellmUserId: text("litellm_user_id"),
    orgRole: text("org_role").$type<OrgRole>(),
    defaultTeamId: uuid("default_team_id").references(() => team.id),
    githubLogin: text("github_login"),
    commitEmails: jsonb("commit_emails").$type<string[]>().notNull().default([]),
    machineCertificates: jsonb("machine_certificates").$type<string[]>().notNull().default([]),
    disabledAt: ts("disabled_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("user_org_email").on(t.orgId, t.email),
    uniqueIndex("user_litellm").on(t.orgId, t.litellmUserId),
  ],
);

/**
 * Which person a provider account belongs to. A plan user on the org's enrollment token has no key
 * of their own; the account their harness reports on every call is what identifies them. The
 * harness asserts it and nothing verifies it, so it decides attribution and never access.
 */
export const providerAccount = pgTable(
  "provider_account",
  {
    id: id(),
    orgId: uuid("org_id").notNull().references(() => org.id),
    userId: uuid("user_id").notNull().references(() => user.id),
    provider: text("provider").$type<AccountProvider>().notNull(),
    accountId: text("account_id").notNull(),
    /** Who said so: the person's own install command, or an admin from the Unattributed queue. */
    source: text("source").$type<"installer" | "admin">().notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("provider_account_id").on(t.orgId, t.provider, t.accountId), index("provider_account_user").on(t.userId)],
);

export const membership = pgTable(
  "membership",
  {
    orgId: uuid("org_id").notNull().references(() => org.id),
    userId: uuid("user_id").notNull().references(() => user.id),
    teamId: uuid("team_id").notNull().references(() => team.id),
    role: text("role").$type<TeamRole>().notNull().default("member"),
  },
  (t) => [primaryKey({ columns: [t.userId, t.teamId] })],
);

/**
 * Keys that stand for a person or a service account: service-account and CI keys, a plan user's
 * key, and keys an admin mapped from the Unattributed queue. The raw key is never stored.
 */
export const apiKey = pgTable(
  "api_key",
  {
    id: id(),
    orgId: uuid("org_id").notNull().references(() => org.id),
    userId: uuid("user_id").references(() => user.id),
    teamId: uuid("team_id").notNull().references(() => team.id),
    litellmKeyAlias: text("litellm_key_alias").notNull(),
    /** LiteLLM's hash of the key, as call records carry it. Traffic on a key with no LiteLLM user resolves through this. */
    keyHash: text("key_hash"),
    harnessLabel: text("harness_label"),
    lastUsedAt: ts("last_used_at"),
    revokedAt: ts("revoked_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("api_key_hash").on(t.orgId, t.keyHash)],
);

/**
 * What the install command's hook forwarder sends with every event of a session that never goes
 * through the router (spec § Sign-in and onboarding, Hook authentication). One per install, so one
 * machine can be revoked alone. It can only add hook events and is never a LiteLLM key; it names
 * its person, which is all a hook-only session has to go on. Only the hash is stored.
 */
export const hookToken = pgTable(
  "hook_token",
  {
    id: id(),
    orgId: uuid("org_id").notNull().references(() => org.id),
    userId: uuid("user_id").notNull().references(() => user.id),
    tokenHash: text("token_hash").notNull(),
    /** The machine it was issued to, as the install command named it. */
    label: text("label").notNull(),
    lastUsedAt: ts("last_used_at"),
    revokedAt: ts("revoked_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("hook_token_hash").on(t.tokenHash), index("hook_token_user").on(t.userId)],
);

/**
 * Hook events waiting for the worker, already masked. They hold prompt text and tool output, so the
 * worker deletes each one once it is processed, and retention removes any left past the org's payload
 * retention.
 */
export const hookEvent = pgTable(
  "hook_event",
  {
    id: id(),
    orgId: uuid("org_id").notNull().references(() => org.id),
    userId: uuid("user_id").notNull().references(() => user.id),
    harness: text("harness").$type<Harness>().notNull(),
    externalSessionId: text("external_session_id").notNull(),
    kind: text("kind").$type<HookEventKind>().notNull(),
    /** The forwarder's id for the event, the same on every retry; for usage, the model request's id. */
    eventId: text("event_id").notNull(),
    data: jsonb("data").$type<Record<string, unknown>>().notNull(),
    /** When the hook fired, by the developer's clock. Events of a session are processed in this order. */
    at: ts("at").notNull(),
    receivedAt: ts("received_at").notNull().defaultNow(),
    /** Failed attempts to process the event's session; after five the session's events are dropped and counted. */
    attempts: integer("attempts").notNull().default(0),
  },
  (t) => [uniqueIndex("hook_event_id").on(t.orgId, t.eventId), index("hook_event_session").on(t.orgId, t.harness, t.externalSessionId, t.at)],
);

export const session = pgTable(
  "session",
  {
    id: id(),
    orgId: uuid("org_id").notNull().references(() => org.id),
    userId: uuid("user_id").references(() => user.id),
    teamId: uuid("team_id").references(() => team.id),
    harness: text("harness").$type<Harness>().notNull(),
    externalSessionId: text("external_session_id").notNull(),
    inferred: boolean("inferred").notNull().default(false),
    capturedBy: text("captured_by").$type<CaptureSource>().notNull().default("router"),
    /** The harness release, from its user agent on the session's latest call. */
    harnessVersion: text("harness_version"),
    /** The provider account a plan session ran on, as the harness reported it. */
    providerAccountId: text("provider_account_id"),
    repo: text("repo"),
    branch: text("branch"),
    cwd: text("cwd"),
    highWater: jsonb("high_water").$type<HighWater>().notNull().default({}),
    currentTaskId: uuid("current_task_id"),
    currentTurnId: uuid("current_turn_id"),
    turnCount: integer("turn_count").notNull().default(0),
    firstCallAt: ts("first_call_at").notNull(),
    lastCallAt: ts("last_call_at").notNull(),
  },
  (t) => [
    uniqueIndex("session_external").on(t.orgId, t.harness, t.externalSessionId),
    index("session_user").on(t.orgId, t.userId, t.lastCallAt),
  ],
);

export const task = pgTable(
  "task",
  {
    id: id(),
    orgId: uuid("org_id").notNull().references(() => org.id),
    teamId: uuid("team_id").notNull().references(() => team.id),
    key: text("key").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    status: text("status").$type<TaskStatus>().notNull(),
    statusSource: text("status_source").$type<"auto" | "manual">().notNull().default("auto"),
    statusConfidence: numeric("status_confidence", { precision: 4, scale: 3, mode: "number" }),
    /** Signal ids that justify the current status ("why this status"). */
    evidence: jsonb("evidence").$type<string[]>().notNull().default([]),
    flags: jsonb("flags").$type<TaskFlags>().notNull().default({}),
    fieldLocks: jsonb("field_locks").$type<FieldLocks>().notNull().default({}),
    suggestion: jsonb("suggestion").$type<TaskSuggestion>(),
    origin: text("origin").$type<"planned" | "auto">().notNull(),
    type: text("type").$type<"task" | "question">().notNull().default("task"),
    ownerId: uuid("owner_id").references(() => user.id),
    priority: text("priority").$type<"P0" | "P1" | "P2" | "P3">(),
    dueDate: date("due_date"),
    acceptanceCriteria: jsonb("acceptance_criteria").$type<AcceptanceCriterion[]>().notNull().default([]),
    labels: jsonb("labels").$type<string[]>().notNull().default([]),
    keywords: jsonb("keywords").$type<string[]>().notNull().default([]),
    parentId: uuid("parent_id"),
    followUpOfId: uuid("follow_up_of_id"),
    repo: text("repo"),
    branches: jsonb("branches").$type<string[]>().notNull().default([]),
    harnesses: jsonb("harnesses").$type<Harness[]>().notNull().default([]),
    rank: numeric("rank", { mode: "number" }),
    inputTokens: tokens("input_tokens"),
    outputTokens: tokens("output_tokens"),
    cacheReadTokens: tokens("cache_read_tokens"),
    cacheWriteTokens: tokens("cache_write_tokens"),
    estimatedCost: money("estimated_cost").notNull().default(0),
    reconciledCost: money("reconciled_cost"),
    costState: text("cost_state").$type<CostState>().notNull().default("estimated"),
    /** Rolled up from the task's turns and calls, with the tokens above. */
    prompts: integer("prompts").notNull().default(0),
    toolCalls: integer("tool_calls").notNull().default(0),
    visibility: text("visibility").$type<"team" | "private">().notNull().default("team"),
    summaryDueAt: ts("summary_due_at"),
    lastSummarizedAt: ts("last_summarized_at"),
    lastActivityAt: ts("last_activity_at").notNull().defaultNow(),
    archivedAt: ts("archived_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("task_org_key").on(t.orgId, t.key),
    index("task_board").on(t.orgId, t.teamId, t.status, t.lastActivityAt),
    index("task_owner").on(t.orgId, t.ownerId),
    index("task_summary_due").on(t.summaryDueAt),
  ],
);

export const turn = pgTable(
  "turn",
  {
    id: id(),
    orgId: uuid("org_id").notNull().references(() => org.id),
    sessionId: uuid("session_id").notNull().references(() => session.id),
    taskId: uuid("task_id").references(() => task.id),
    sequence: integer("sequence").notNull(),
    /** The harness's own turn id, where it sends one. */
    externalTurnId: text("external_turn_id"),
    /** Raw-payload class data: subject to payload retention, shown only at the team's prompt visibility level. */
    promptText: text("prompt_text"),
    promptPointer: text("prompt_pointer"),
    lastAssistantText: text("last_assistant_text"),
    hasWork: boolean("has_work").notNull().default(false),
    startedAt: ts("started_at").notNull(),
    endedAt: ts("ended_at"),
  },
  (t) => [uniqueIndex("turn_session_seq").on(t.sessionId, t.sequence), index("turn_task").on(t.taskId)],
);

export const call = pgTable(
  "call",
  {
    id: id(),
    orgId: uuid("org_id").notNull().references(() => org.id),
    litellmCallId: text("litellm_call_id").notNull(),
    sessionId: uuid("session_id").references(() => session.id),
    turnId: uuid("turn_id").references(() => turn.id),
    taskId: uuid("task_id").references(() => task.id),
    userId: uuid("user_id").references(() => user.id),
    teamId: uuid("team_id").references(() => team.id),
    agentId: text("agent_id"),
    parentAgentId: text("parent_agent_id"),
    billingContainerId: uuid("billing_container_id").references(() => billingContainer.id),
    keyHash: text("key_hash"),
    /** The LiteLLM user the key resolved to, as received: what an admin maps when the call has no person. */
    litellmUserId: text("litellm_user_id"),
    /** The provider account the harness reported, on plan traffic. */
    accountProvider: text("account_provider").$type<AccountProvider>(),
    providerAccountId: text("provider_account_id"),
    model: text("model"),
    provider: text("provider"),
    /** The router route the call came in on, such as `/v1/responses`; it says which wire format the harness spoke. */
    route: text("route"),
    inputTokens: tokens("input_tokens"),
    outputTokens: tokens("output_tokens"),
    cacheReadTokens: tokens("cache_read_tokens"),
    cacheWriteTokens: tokens("cache_write_tokens"),
    estimatedCost: money("estimated_cost").notNull().default(0),
    reconciledCost: money("reconciled_cost"),
    costState: text("cost_state").$type<CostState>().notNull().default("estimated"),
    latencyMs: integer("latency_ms"),
    /** Tool results the call's new messages carried: one per tool the agent ran since its last call. */
    toolCalls: integer("tool_calls").notNull().default(0),
    status: text("status").$type<"success" | "failure">().notNull(),
    auxiliary: boolean("auxiliary").notNull().default(false),
    /** Null for routed harness traffic. */
    overhead: text("overhead").$type<OverheadKind>(),
    payloadPointer: text("payload_pointer"),
    startedAt: ts("started_at").notNull(),
    endedAt: ts("ended_at"),
  },
  (t) => [
    uniqueIndex("call_litellm").on(t.orgId, t.litellmCallId),
    index("call_task").on(t.taskId),
    index("call_session").on(t.sessionId, t.startedAt),
    index("call_unattributed").on(t.orgId, t.startedAt).where(sql`${t.userId} is null and ${t.overhead} is null`),
    index("call_overhead").on(t.orgId, t.startedAt).where(sql`${t.overhead} is not null`),
  ],
);

export const taskContributor = pgTable(
  "task_contributor",
  {
    orgId: uuid("org_id").notNull().references(() => org.id),
    taskId: uuid("task_id").notNull().references(() => task.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => user.id),
    calls: integer("calls").notNull().default(0),
    tokens: tokens("tokens"),
    estimatedCost: money("estimated_cost").notNull().default(0),
    reconciledCost: money("reconciled_cost"),
  },
  (t) => [primaryKey({ columns: [t.taskId, t.userId] })],
);

export const taskLink = pgTable(
  "task_link",
  {
    id: id(),
    orgId: uuid("org_id").notNull().references(() => org.id),
    taskId: uuid("task_id").notNull().references(() => task.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id").notNull().references(() => session.id),
    method: text("method").$type<LinkMethod>().notNull(),
    confidence: numeric("confidence", { precision: 4, scale: 3, mode: "number" }),
    linkedBy: uuid("linked_by").references(() => user.id),
    createdAt: ts("created_at").notNull().defaultNow(),
    unlinkedAt: ts("unlinked_at"),
  },
  (t) => [uniqueIndex("task_link_pair").on(t.taskId, t.sessionId)],
);

export const signal = pgTable(
  "signal",
  {
    id: id(),
    /** Monotonic order of arrival; status rules compare positions, not clocks. */
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity().notNull(),
    orgId: uuid("org_id").notNull().references(() => org.id),
    taskId: uuid("task_id").references(() => task.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id").references(() => session.id),
    turnId: uuid("turn_id").references(() => turn.id),
    callId: uuid("call_id").references(() => call.id),
    kind: text("kind").$type<SignalKind>().notNull(),
    outcome: text("outcome").$type<"success" | "failure">().notNull(),
    partial: boolean("partial").notNull().default(false),
    details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
    actorId: uuid("actor_id").references(() => user.id),
    source: text("source").$type<SignalSource>().notNull(),
    /** Makes replays idempotent: one signal per tool call and kind. */
    dedupKey: text("dedup_key").notNull(),
    at: ts("at").notNull(),
  },
  (t) => [uniqueIndex("signal_dedup").on(t.orgId, t.dedupKey), index("signal_task").on(t.taskId, t.seq)],
);

export const taskEvent = pgTable(
  "task_event",
  {
    id: id(),
    orgId: uuid("org_id").notNull().references(() => org.id),
    taskId: uuid("task_id").notNull().references(() => task.id, { onDelete: "cascade" }),
    kind: text("kind").$type<TaskEventKind>().notNull(),
    field: text("field"),
    from: text("from"),
    to: text("to"),
    source: text("source").$type<TaskEventSource>().notNull(),
    actorId: uuid("actor_id").references(() => user.id),
    evidence: jsonb("evidence").$type<string[]>().notNull().default([]),
    at: ts("at").notNull().defaultNow(),
  },
  (t) => [index("task_event_task").on(t.taskId, t.at)],
);

export const billingLine = pgTable("billing_line", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => org.id),
  billingContainerId: uuid("billing_container_id").notNull().references(() => billingContainer.id),
  day: date("day").notNull(),
  model: text("model"),
  lineItem: text("line_item").notNull(),
  billedCost: money("billed_cost").notNull(),
  allocationFactor: numeric("allocation_factor", { mode: "number" }),
  source: text("source").notNull(),
  state: text("state").$type<"reconciled" | "final">().notNull(),
});

export const summary = pgTable(
  "summary",
  {
    id: id(),
    orgId: uuid("org_id").notNull().references(() => org.id),
    taskId: uuid("task_id").notNull().references(() => task.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull(),
    proposedStatus: text("proposed_status").$type<TaskStatus>(),
    confidence: numeric("confidence", { precision: 4, scale: 3, mode: "number" }),
    model: text("model").notNull(),
    tokens: integer("tokens").notNull().default(0),
    cost: money("cost").notNull().default(0),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("summary_task_version").on(t.taskId, t.version)],
);

export const auditLog = pgTable(
  "audit_log",
  {
    id: id(),
    orgId: uuid("org_id").notNull().references(() => org.id),
    actorId: uuid("actor_id").references(() => user.id),
    action: text("action").notNull(),
    target: text("target"),
    details: jsonb("details"),
    at: ts("at").notNull().defaultNow(),
  },
  (t) => [index("audit_org_at").on(t.orgId, t.at)],
);
