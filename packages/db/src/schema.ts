// Data model from spec/ambiently-spec.md § Data model.
// Every table except `org` carries `org_id`.
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  date,
  foreignKey,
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
/** `associate` is the question of which open work items' titles are close to a task's (spec/pms-integration.md). */
export type OverheadKind = "summarizer" | "segmenter" | "planning" | "associate" | "other";
export type SignalKind = "test_run" | "edit" | "commit" | "push" | "pr_opened" | "pr_merged" | "deploy";
export type SignalSource = "transcript" | "hook" | "otel" | "github";
export type LinkMethod = "key" | "branch" | "mcp" | "suggestion" | "auto";
export type TaskEventKind = "status_change" | "edit" | "link" | "unlink" | "merge" | "split" | "created";
export type TaskEventSource = "rule" | "summarizer" | "user" | "github";

// Project management and GitHub integrations (spec/pms-integration.md, spec/github-integration.md).
/** The tools a connection can be to. GitHub Issues is the third adapter of the same shape. */
export type PmsTool = "jira" | "monday" | "github";
/** The last three are GitHub's only: tokens come from the relay, and an owner can suspend or uninstall the app. */
/** `choosing_site`: an authorization that reaches several Jira sites, waiting for the admin to pick one; nothing syncs until then. */
export type ConnectionState = "choosing_site" | "waiting_for_webhook" | "connected" | "credential_failed" | "paused" | "no_token" | "suspended" | "uninstalled";
export type ContainerState = "ok" | "unreachable";
/** Pull links token tasks to work items people made and writes back a link; push also creates and updates items for them. */
export type ContainerMode = "pull" | "push";
/** A work item's status, normalized: `open` is a tool that only says "not done". The tool's own label is kept beside it. */
export type WorkItemStatus = "todo" | "in_progress" | "done" | "open";
/** A removed or dismissed row stays: it is what keeps the association step from making the same link again. */
export type AssociationState = "linked" | "suggested" | "dismissed" | "removed";
/**
 * Where the evidence for an association came from. `push` is an item push mode created for the task,
 * `create` one a person created from the task panel; `closing_reference` and `linked_branch` are GitHub's.
 */
export type AssociationMethod = "branch" | "commit" | "pr" | "prompt" | "suggestion" | "manual" | "push" | "create" | "closing_reference" | "linked_branch";
/** How a repository came to be tied to a container: learned from references, matched by name, picked while linking by hand, or set by an admin. */
export type TieSource = "inferred" | "name" | "picked" | "admin" | "created";
/** A proposed tie waits for a team admin's click; only an active one narrows candidates or takes pushes. */
export type TieState = "active" | "proposed";
export type PullRequestState = "open" | "closed" | "merged";
/** Produced links (`created`, `branch`, `commits`) carry status evidence; a `manual` one never does. */
export type PullRequestLinkMethod = "created" | "branch" | "commits" | "manual";
/** A commit signal: seen in the agent's output, confirmed on GitHub, or rewritten away by an amend, rebase or force push. */
export type CommitState = "seen" | "confirmed" | "rewritten";
export type GithubAccountSource = "saml" | "sign_in" | "admin";
/** Whether a tool event was delivered by a webhook or found by polling; polled changes are how missed webhooks are counted. */
export type PmsEventOrigin = "webhook" | "poll";

/** What push mode needs to create items in a container, chosen when it is switched on. */
/** A connection's own settings, set in Settings → Integrations. */
export interface ConnectionSettings {
  /**
   * Jira: a team-managed Kanban project for each repository, in push mode, tied to it (decided Oct 15,
   * 2026). On since `since` for repositories mapped from then on; `includeExisting` covers the rest.
   */
  createProjects?: { since: string; includeExisting?: boolean };
}

export interface PushSettings {
  /** When push mode was switched on (ISO time): only token tasks active after it are pushed. */
  since?: string;
  /** Jira: the issue type, and a value for each field the project requires on create. */
  issueType?: string;
  requiredFields?: Record<string, unknown>;
  /** monday.com: the group new items go into. */
  groupId?: string;
  /** monday.com: the long-text column the description goes into (its description mutation fails, stage 1). */
  descriptionField?: string;
  /** monday.com: the board's status label for each of Ambiently's statuses. Jira moves by status category instead. */
  statusMap?: Partial<Record<TaskStatus, string>>;
}

/** What Ambiently last wrote on a work item, to compare against what the tool holds. */
export interface WorkItemWrite {
  tasks: number;
  tokens: number;
  cost: number;
  /** Push mode's fields, when it wrote them. `status` is Ambiently's status the item was moved to. */
  title?: string;
  description?: string;
  status?: string;
  /** A status the tool's workflow refused: not tried again until the task's status changes. */
  statusRefused?: string;
}

/** The evidence an association rests on: where a reference was found, or what a suggestion scored. */
export interface AssociationEvidence {
  reference?: string;
  /** `branch`, `commit`, `pr_title`, `pr_body`, `prompt`, `closing_reference`, `linked_branch`. */
  foundIn?: string;
  /** The branch name, commit SHA, pull request or turn the reference was read from. */
  source?: string;
  score?: number;
}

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
    /** When the repository was mapped: a connection that creates projects for new repositories goes by it. */
    createdAt: ts("created_at").notNull().defaultNow(),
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
    /** When the association step should next look at this task for work items to link (spec/pms-integration.md). */
    associationDueAt: ts("association_due_at"),
    lastActivityAt: ts("last_activity_at").notNull().defaultNow(),
    archivedAt: ts("archived_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("task_org_key").on(t.orgId, t.key),
    index("task_board").on(t.orgId, t.teamId, t.status, t.lastActivityAt),
    index("task_owner").on(t.orgId, t.ownerId),
    index("task_summary_due").on(t.summaryDueAt),
    index("task_association_due").on(t.associationDueAt),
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

// Project management and GitHub integrations (spec/pms-integration.md § Data model sketch,
// spec/github-integration.md § Data model sketch). A token task is made from usage and nothing
// here changes it; these tables only join it, after the fact, to the work items, pull requests and
// commits it relates to.

/**
 * One connected Jira site, monday.com account or GitHub installation. The credential and webhook
 * secrets are sealed with the org's payload key, bound to the connection's id, and never returned
 * by any query. For GitHub the tenant is the installation id and there is no credential of its own:
 * tokens come from the relay.
 */
export const pmsConnection = pgTable(
  "pms_connection",
  {
    id: id(),
    orgId: uuid("org_id").notNull().references(() => org.id),
    tool: text("tool").$type<PmsTool>().notNull(),
    /** Jira's cloud id, monday.com's account id, GitHub's installation id. */
    tenantId: text("tenant_id").notNull(),
    /** The site URL, account slug or organization login, for display and for building links. */
    name: text("name").notNull(),
    /** Sealed. Null for GitHub. */
    credential: text("credential"),
    /** Sealed. Generated by Ambiently for Jira and GitHub; the secret in monday.com's URL. */
    webhookSecret: text("webhook_secret"),
    /** During a rotation, the old secret is accepted until `previousSecretUntil`. Sealed. */
    previousWebhookSecret: text("previous_webhook_secret"),
    previousSecretUntil: ts("previous_secret_until"),
    /** The tool's API version the adapter is pinned to (monday.com's `API-Version`). */
    apiVersion: text("api_version"),
    state: text("state").$type<ConnectionState>().notNull().default("waiting_for_webhook"),
    /** What went wrong, for the dashboard; never a credential or a body. */
    lastError: text("last_error"),
    lastEventAt: ts("last_event_at"),
    /** Where polling stopped, per tool. */
    pollCursor: jsonb("poll_cursor").$type<Record<string, unknown>>().notNull().default({}),
    settings: jsonb("settings").$type<ConnectionSettings>().notNull().default({}),
    connectedBy: uuid("connected_by").references(() => user.id),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("pms_connection_tenant").on(t.orgId, t.tool, t.tenantId)],
);

/**
 * A Jira project, a monday.com board, or a GitHub repository or Project. The three field ids are
 * monday.com's: a board can have several status and people columns, so an admin picks which is
 * which and which link column takes Ambiently's link.
 */
export const pmsContainer = pgTable(
  "pms_container",
  {
    id: id(),
    orgId: uuid("org_id").notNull().references(() => org.id),
    connectionId: uuid("connection_id").notNull().references(() => pmsConnection.id, { onDelete: "cascade" }),
    externalId: text("external_id").notNull(),
    /**
     * A Jira project's key (`PAY`). The engine never links a task key with a connected Jira project's
     * key to an Ambiently task: such a key is evidence for an association and nothing else.
     */
    key: text("key"),
    name: text("name").notNull(),
    statusField: text("status_field"),
    assigneeField: text("assignee_field"),
    linkField: text("link_field"),
    state: text("state").$type<ContainerState>().notNull().default("ok"),
    mode: text("mode").$type<ContainerMode>().notNull().default("pull"),
    pushSettings: jsonb("push_settings").$type<PushSettings>().notNull().default({}),
    /** The repository Ambiently created this project for, when it did: such a repository never gets another. */
    createdForRepo: text("created_for_repo"),
    /** The webhooks Ambiently made on this container (monday.com's, one per event), removed again on disconnect. A tool's webhook listing does not say who made each. */
    webhookIds: jsonb("webhook_ids").$type<string[]>().notNull().default([]),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("pms_container_external").on(t.connectionId, t.externalId), index("pms_container_org").on(t.orgId)],
);

/**
 * A change from a tool waiting for the worker: a webhook delivery or a polled difference, already
 * checked, reduced to the fields Ambiently uses and masked. Deleted once handled. It holds the
 * tool's text, so it is payload class for retention, like `hook_event`.
 */
export const pmsEvent = pgTable(
  "pms_event",
  {
    id: id(),
    orgId: uuid("org_id").notNull().references(() => org.id),
    connectionId: uuid("connection_id").notNull().references(() => pmsConnection.id, { onDelete: "cascade" }),
    /** The tool's delivery id, the same on every retry; for a polled change, one Ambiently makes from the item and its update time. */
    deliveryId: text("delivery_id").notNull(),
    kind: text("kind").notNull(),
    data: jsonb("data").$type<Record<string, unknown>>().notNull(),
    origin: text("origin").$type<PmsEventOrigin>().notNull(),
    receivedAt: ts("received_at").notNull().defaultNow(),
    attempts: integer("attempts").notNull().default(0),
  },
  (t) => [uniqueIndex("pms_event_delivery").on(t.connectionId, t.deliveryId), index("pms_event_org").on(t.orgId, t.receivedAt)],
);

/**
 * A tie: a repository to a container its work is tracked in. Read only by the association step
 * (title candidates come only from tied containers) and by push mode (a repository pushes into its
 * push target). Never by segmentation: a task's team still follows its repository through `team_repo`.
 */
export const projectContainer = pgTable(
  "project_container",
  {
    id: id(),
    orgId: uuid("org_id").notNull().references(() => org.id),
    /** The repository as `team_repo` names it; follows that row when it is renamed from a bare name to the full one. */
    repo: text("repo").notNull(),
    containerId: uuid("container_id").notNull().references(() => pmsContainer.id, { onDelete: "cascade" }),
    source: text("source").$type<TieSource>().notNull(),
    state: text("state").$type<TieState>().notNull().default("active"),
    /** The one tied container in push mode that this repository's tasks are pushed into. */
    pushTarget: boolean("push_target").notNull().default(false),
    createdBy: uuid("created_by").references(() => user.id),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.repo], foreignColumns: [teamRepo.orgId, teamRepo.repo] }).onUpdate("cascade").onDelete("cascade"),
    uniqueIndex("project_container_pair").on(t.orgId, t.repo, t.containerId),
    uniqueIndex("project_container_push_target").on(t.orgId, t.repo).where(sql`${t.pushTarget}`),
  ],
);

/**
 * A reference copy of a work item Ambiently links to or might suggest: enough to show it and to
 * know whether what Ambiently wrote there still stands. Kept current by webhooks and polling,
 * checked nightly. Metadata class for retention; removed with its connection.
 */
export const workItem = pgTable(
  "work_item",
  {
    id: id(),
    orgId: uuid("org_id").notNull().references(() => org.id),
    connectionId: uuid("connection_id").notNull().references(() => pmsConnection.id, { onDelete: "cascade" }),
    containerId: uuid("container_id").notNull().references(() => pmsContainer.id, { onDelete: "cascade" }),
    externalId: text("external_id").notNull(),
    /** What people write: `PAY-142`, a monday.com item id, `#123`. */
    reference: text("reference").notNull(),
    url: text("url").notNull(),
    /** Masked before storage, cut at 500 characters. */
    title: text("title").notNull(),
    statusCategory: text("status_category").$type<WorkItemStatus>().notNull().default("open"),
    /** The tool's own label, for display only. Nothing branches on it. */
    statusLabel: text("status_label"),
    /** Names only, for display. People are not linked to their tool accounts. */
    assignees: jsonb("assignees").$type<string[]>().notNull().default([]),
    externalUpdatedAt: ts("external_updated_at"),
    deletedAt: ts("deleted_at"),
    lastWrite: jsonb("last_write").$type<WorkItemWrite>(),
    lastWrittenAt: ts("last_written_at"),
    lastCheckedAt: ts("last_checked_at"),
    /** When the link in the tool should next be refreshed; set on any change to its links or their totals, written on a debounce. */
    linkDueAt: ts("link_due_at"),
    /** The task push mode created this item for, when it did. */
    createdForTaskId: uuid("created_for_task_id").references(() => task.id, { onDelete: "set null" }),
    /** Fields a person changed in the tool on an item push mode created; Ambiently never writes them again. */
    lockedFields: jsonb("locked_fields").$type<string[]>().notNull().default([]),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("work_item_external").on(t.connectionId, t.externalId),
    index("work_item_container").on(t.containerId),
    index("work_item_link_due").on(t.linkDueAt),
  ],
);

/**
 * The association between a token task and a work item. Many tasks per work item; a task normally
 * has at most one but nothing forbids more. A `removed` or `dismissed` row stays and stops the step
 * from making the same link again; a `push` row in any state stops a task from being given a second item.
 */
export const taskWorkItem = pgTable(
  "task_work_item",
  {
    id: id(),
    orgId: uuid("org_id").notNull().references(() => org.id),
    taskId: uuid("task_id").notNull().references(() => task.id, { onDelete: "cascade" }),
    workItemId: uuid("work_item_id").notNull().references(() => workItem.id, { onDelete: "cascade" }),
    state: text("state").$type<AssociationState>().notNull(),
    method: text("method").$type<AssociationMethod>().notNull(),
    evidence: jsonb("evidence").$type<AssociationEvidence>().notNull().default({}),
    confidence: numeric("confidence", { precision: 4, scale: 3, mode: "number" }),
    linkedBy: uuid("linked_by").references(() => user.id),
    createdAt: ts("created_at").notNull().defaultNow(),
    /** Who removed or dismissed it, and when; `reason` is `wrong_item`, `not_tracked` or `other`. */
    resolvedBy: uuid("resolved_by").references(() => user.id),
    resolvedAt: ts("resolved_at"),
    reason: text("reason"),
  },
  (t) => [uniqueIndex("task_work_item_pair").on(t.taskId, t.workItemId), index("task_work_item_item").on(t.workItemId)],
);

/** Stops automatic links from a branch to a work item, for every later task in the repository: "also stop linking work on this branch to PAY-142". */
export const linkBlock = pgTable(
  "link_block",
  {
    id: id(),
    orgId: uuid("org_id").notNull().references(() => org.id),
    repo: text("repo").notNull(),
    branch: text("branch").notNull(),
    workItemId: uuid("work_item_id").notNull().references(() => workItem.id, { onDelete: "cascade" }),
    createdBy: uuid("created_by").references(() => user.id),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("link_block_pair").on(t.orgId, t.repo, t.branch, t.workItemId)],
);

/**
 * Which person a GitHub account is, stored by numeric id since logins change. Decides attribution
 * (who opened, reviewed or merged, whose issues are candidates) and never access.
 */
export const githubAccount = pgTable(
  "github_account",
  {
    id: id(),
    orgId: uuid("org_id").notNull().references(() => org.id),
    userId: uuid("user_id").notNull().references(() => user.id),
    githubUserId: bigint("github_user_id", { mode: "number" }).notNull(),
    login: text("login").notNull(),
    /** Verified emails from sign-in; recorded on the person as commit emails too. */
    emails: jsonb("emails").$type<string[]>().notNull().default([]),
    source: text("source").$type<GithubAccountSource>().notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("github_account_id").on(t.orgId, t.githubUserId), index("github_account_user").on(t.userId)],
);

/** A reference copy of a pull request a token task produced or was linked to. Metadata class for retention. */
export const pullRequest = pgTable(
  "pull_request",
  {
    id: id(),
    orgId: uuid("org_id").notNull().references(() => org.id),
    connectionId: uuid("connection_id").notNull().references(() => pmsConnection.id, { onDelete: "cascade" }),
    repo: text("repo").notNull(),
    number: integer("number").notNull(),
    nodeId: text("node_id"),
    /** Masked before storage. */
    title: text("title").notNull(),
    state: text("state").$type<PullRequestState>().notNull(),
    draft: boolean("draft").notNull().default(false),
    headRepo: text("head_repo"),
    headRef: text("head_ref"),
    headSha: text("head_sha"),
    baseRef: text("base_ref"),
    /** The merge commit, the squashed commit, or the commit the base was rebased to: what a deployment names. */
    mergeCommitSha: text("merge_commit_sha"),
    authorGithubUserId: bigint("author_github_user_id", { mode: "number" }),
    openedAt: ts("opened_at"),
    mergedAt: ts("merged_at"),
    closedAt: ts("closed_at"),
    externalUpdatedAt: ts("external_updated_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("pull_request_number").on(t.connectionId, t.repo, t.number), index("pull_request_merge_sha").on(t.mergeCommitSha)],
);

/** A token task's link to a pull request. Produced links carry status evidence; a removed row stays so the link is not made again. */
export const taskPullRequest = pgTable(
  "task_pull_request",
  {
    id: id(),
    orgId: uuid("org_id").notNull().references(() => org.id),
    taskId: uuid("task_id").notNull().references(() => task.id, { onDelete: "cascade" }),
    pullRequestId: uuid("pull_request_id").notNull().references(() => pullRequest.id, { onDelete: "cascade" }),
    state: text("state").$type<"linked" | "removed">().notNull(),
    method: text("method").$type<PullRequestLinkMethod>().notNull(),
    linkedBy: uuid("linked_by").references(() => user.id),
    createdAt: ts("created_at").notNull().defaultNow(),
    removedBy: uuid("removed_by").references(() => user.id),
    removedAt: ts("removed_at"),
    reason: text("reason"),
  },
  (t) => [uniqueIndex("task_pull_request_pair").on(t.taskId, t.pullRequestId), index("task_pull_request_pr").on(t.pullRequestId)],
);

/** One per commit a token task made, so a deployment by SHA can find its tasks. */
export const taskCommit = pgTable(
  "task_commit",
  {
    id: id(),
    orgId: uuid("org_id").notNull().references(() => org.id),
    taskId: uuid("task_id").notNull().references(() => task.id, { onDelete: "cascade" }),
    repo: text("repo"),
    /** As the agent's output printed it, often seven characters. */
    shaSeen: text("sha_seen").notNull(),
    /** The full SHA, once GitHub confirms it. */
    sha: text("sha"),
    signalId: uuid("signal_id").references(() => signal.id, { onDelete: "set null" }),
    pullRequestId: uuid("pull_request_id").references(() => pullRequest.id, { onDelete: "set null" }),
    state: text("state").$type<CommitState>().notNull().default("seen"),
    confirmedAt: ts("confirmed_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("task_commit_pair").on(t.taskId, t.shaSeen), index("task_commit_sha").on(t.sha)],
);
