// The one shape every tool fits (spec/pms-integration.md § One integration, two adapters): Jira,
// monday.com and GitHub each get an adapter that does the same things, and nothing above an
// adapter knows which tool it is talking to. Each real adapter (jira.ts, monday.ts) was written
// against responses captured from a live account (test/fixtures/, spec § Verification strategy,
// stage 1); the fake (fake.ts) serves tests and development.
import type { PmsTool, PushSettings, TaskStatus, WorkItemStatus } from "@ambiently/db";

/** A Jira project, a monday.com board, or a GitHub repository. */
export interface ContainerRef {
  externalId: string;
  /** A Jira project's key; null elsewhere. */
  key: string | null;
  name: string;
  /** monday.com: the board's columns an admin can pick the status, assignee and link columns from. */
  fields?: { id: string; name: string; type: "status" | "people" | "link" | "other" }[];
  /** The webhooks Ambiently made on this container, so that removing them never touches anyone else's. */
  webhookIds?: string[];
}

/** A work item as the tool holds it now: the reference copy Ambiently keeps (`work_item`). */
export interface WorkItemRef {
  externalId: string;
  containerExternalId: string;
  /** What people write: `PAY-142`, a monday.com item id, `#123`. */
  reference: string;
  url: string;
  title: string;
  statusCategory: WorkItemStatus;
  statusLabel: string | null;
  assignees: string[];
  updatedAt: Date | null;
  deleted?: boolean;
}

/** Where an item's status, assignee and link live, on a tool that lets a board choose (monday.com). */
export interface ContainerFields {
  statusField?: string | null;
  assigneeField?: string | null;
  linkField?: string | null;
}

export interface ItemTarget extends ContainerFields {
  externalId: string;
  containerExternalId: string;
  /** Ambiently's own id for the work item: what names its link in the tool (Jira's `globalId`). */
  ambientlyId: string;
}

/** What Ambiently writes on a work item: one link, pointing at its page, with the totals in the text. */
export interface LinkTotals {
  tasks: number;
  tokens: number;
  cost: number;
  url: string;
}

/**
 * What push mode writes on an item it created (spec: What push mode writes). The adapter renders
 * each: the description as Jira's ADF or a monday.com long-text column, with the task's link added,
 * and the status as a transition into the matching category (Jira) or the board's mapped label.
 */
export interface ItemFields {
  title?: string;
  description?: string;
  status?: TaskStatus;
  /** The task's page in Ambiently, linked from the description. */
  url?: string;
}

/** A container in push mode, with what creating there needs. */
export type PushContainer = ContainerRef & ContainerFields & { pushSettings: PushSettings };

/** What switching a container to push mode asks the admin for, with Ambiently's suggestions. */
export type PushRequirements =
  | {
      tool: "jira";
      issueTypes: { id: string; name: string }[];
      issueType: string;
      /** Fields the issue type requires on create that Ambiently does not fill itself. */
      requiredFields: { id: string; name: string; kind: "text" | "option" | "unsupported"; options?: { id: string; value: string }[] }[];
    }
  | {
      tool: "monday";
      groups: { id: string; title: string }[];
      groupId: string | null;
      statusLabels: string[];
      statusMap: Partial<Record<TaskStatus, string>>;
      longTextColumns: { id: string; title: string }[];
    };

/** A change in the tool, as the adapter normalizes it from a webhook delivery or a polled difference. */
export type NormalizedEvent =
  | {
      kind: "work_item_changed";
      containerExternalId: string;
      item: Omit<WorkItemRef, "containerExternalId">;
      /** Who made the change, as the tool identifies them; null when the delivery does not say. */
      actor: string | null;
      changedFields: string[];
      /**
       * Which of the item's fields the delivery actually carried, when it did not carry them all.
       * monday.com sends a rename with the new name alone and a column change with that column
       * alone; the rest of `item` is then filler and must not overwrite the reference copy.
       */
      present?: ("title" | "status" | "assignees")[];
    }
  | { kind: "work_item_deleted"; containerExternalId: string; externalId: string; actor: string | null }
  | { kind: "container_gone"; containerExternalId: string }
  | { kind: "noop"; note: string };

/** Why a call to a tool failed, in terms the sweeps act on. */
export type ToolFailure = "auth" | "not_found" | "rate_limited" | "budget" | "unavailable" | "refused";

export class ToolError extends Error {
  constructor(
    readonly failure: ToolFailure,
    message: string,
    /** How long to wait before trying again, when the tool said. */
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = "ToolError";
  }
}

export interface Budget {
  /** What the tool says is left: monday.com's calls today, Jira's points, GitHub's requests this hour. Null when unknown. */
  remaining: number | null;
  limit: number | null;
}

export interface Adapter {
  readonly tool: PmsTool;
  /** Checks the credential and names the tenant it reaches. Throws a ToolError that says plainly what failed. */
  testCredential(): Promise<{ tenantId: string; name: string }>;
  listContainers(): Promise<ContainerRef[]>;
  /** The work items the references name, among the given containers; references that name nothing are left out. */
  fetchWorkItems(references: string[], containers: (ContainerRef & ContainerFields)[]): Promise<WorkItemRef[]>;
  /** Items open while work happened: not done, and updated since `since`. At most a few dozen. */
  openWorkItems(container: ContainerRef & ContainerFields, since: Date): Promise<WorkItemRef[]>;
  /** A text search, for the manual picker. */
  searchWorkItems(query: string, containers: (ContainerRef & ContainerFields)[]): Promise<WorkItemRef[]>;
  /** Polling: what changed since the cursor, and the cursor to continue from. */
  changesSince(cursor: Record<string, unknown>, containers: (ContainerRef & ContainerFields)[]): Promise<{ events: NormalizedEvent[]; cursor: Record<string, unknown> }>;
  writeLink(item: ItemTarget, totals: LinkTotals): Promise<void>;
  clearLink(item: ItemTarget): Promise<void>;
  /**
   * Jira's admin webhook is made by a Jira admin from what the dashboard shows, so its adapter makes
   * none; monday.com's are made here, one per board and event. Returns the ids made, by container.
   */
  registerWebhooks(containers: ContainerRef[], url: string): Promise<Record<string, string[]>>;
  /** Removes the webhooks a container's `webhookIds` name, and only those. */
  removeWebhooks(containers: ContainerRef[]): Promise<void>;
  /** Push mode: creates an item for a token task, with its title, description and status. */
  createWorkItem?(container: PushContainer, fields: ItemFields & { title: string }, link?: LinkTotals): Promise<WorkItemRef & { statusRefused?: boolean; linkWritten?: boolean }>;
  /**
   * Push mode: writes the changed fields of an item Ambiently created, all together. With `link`, a
   * tool that can (monday.com) writes the link in the same call and says so. A status the workflow
   * refuses is reported, not thrown.
   */
  updateWorkItem?(item: ItemTarget & { pushSettings: PushSettings }, fields: ItemFields, link?: LinkTotals): Promise<{ linkWritten: boolean; statusRefused: boolean }>;
  /** What switching the container to push mode needs, and Ambiently's suggestions for it. */
  pushRequirements?(container: ContainerRef & ContainerFields, issueType?: string | null): Promise<PushRequirements>;
  /**
   * A repository's own project or board (spec: Projects and boards for each repository): the one
   * Ambiently made for it before, found by the marker in its description, or a new one (a
   * team-managed Kanban project with a key not in `avoidKeys`; a board with status, link and
   * description columns). With what push mode needs there, or null when it cannot push (a field
   * Jira requires that Ambiently cannot fill).
   */
  ensureContainerFor?(repo: string, o: { name: string; avoidKeys: Set<string> }): Promise<{ container: ContainerRef & ContainerFields; pushSettings: PushSettings | null; created: boolean }>;
  /** Why this connection cannot create projects or boards (no admin rights, a missing scope), or null when it can. */
  canCreateContainers?(): Promise<string | null>;
  /** The sites the credential reaches, for a tool where one authorization can reach several (Jira). */
  sites?(): Promise<{ id: string; host: string; name: string }[]>;
  /** Extends the life of the webhooks the containers name, for a tool whose webhooks expire (Jira's, after 30 days). */
  refreshWebhooks?(containers: ContainerRef[]): Promise<void>;
  budget(): Budget;
  /**
   * How sparingly the tool's budget asks to be read and written, where a default would spend too
   * much of it. Without it, a link is refreshed on the debounce and open items are listed afresh
   * every few minutes.
   */
  pacing?(): Pacing;
}

/**
 * Where an adapter gets the access token it sends. `oauth`: an app's tokens, renewed when they run
 * out or are refused (oauth.ts); such a connection may register the tool's webhooks itself.
 * `account`: a service account's or a personal token, which the test harness and captures use.
 */
export interface TokenSource {
  readonly kind: "oauth" | "account";
  token(): Promise<string>;
  /** A new token after the tool refused the last one; a ToolError("auth") when there is none to be had. */
  renew(): Promise<string>;
}

/** A token that never changes: a personal API token. */
export class StaticToken implements TokenSource {
  readonly kind = "account" as const;
  constructor(private readonly value: string) {}
  async token(): Promise<string> {
    return this.value;
  }
  async renew(): Promise<string> {
    throw new ToolError("auth", "the tool refused the token");
  }
}

/** A change to a work item's links or their totals reaches the tool this long after it, at the soonest. */
export const LINK_DEBOUNCE_MS = 3 * 60 * 1000;

export interface Pacing {
  /** The least time between two refreshes of one work item's link. A first write and a clear are never held back. */
  linkRefreshMs: number;
  /** How long one container's open items, listed for title candidates, are reused. */
  openItemsMs: number;
}
