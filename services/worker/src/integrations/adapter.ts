// The one shape every tool fits (spec/pms-integration.md § One integration, two adapters): Jira,
// monday.com and GitHub each get an adapter that does the same things, and nothing above an
// adapter knows which tool it is talking to. The real adapters (jira.ts, monday.ts, github.ts) are
// written only after their shapes are captured from live accounts (spec § Verification strategy,
// stage 1); until then every connection is served by the fake (fake.ts).
import type { PmsTool, WorkItemStatus } from "@ambiently/db";

/** A Jira project, a monday.com board, or a GitHub repository. */
export interface ContainerRef {
  externalId: string;
  /** A Jira project's key; null elsewhere. */
  key: string | null;
  name: string;
  /** monday.com: the board's columns an admin can pick the status, assignee and link columns from. */
  fields?: { id: string; name: string; type: "status" | "people" | "link" | "other" }[];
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
}

/** What Ambiently writes on a work item: one link, pointing at its page, with the totals in the text. */
export interface LinkTotals {
  tasks: number;
  tokens: number;
  cost: number;
  url: string;
}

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
  fetchWorkItems(references: string[], containers: ContainerRef[]): Promise<WorkItemRef[]>;
  /** Items open while work happened: not done, and updated since `since`. At most a few dozen. */
  openWorkItems(container: ContainerRef & ContainerFields, since: Date): Promise<WorkItemRef[]>;
  /** A text search, for the manual picker. */
  searchWorkItems(query: string, containers: ContainerRef[]): Promise<WorkItemRef[]>;
  /** Polling: what changed since the cursor, and the cursor to continue from. */
  changesSince(cursor: Record<string, unknown>, containers: (ContainerRef & ContainerFields)[]): Promise<{ events: NormalizedEvent[]; cursor: Record<string, unknown> }>;
  writeLink(item: ItemTarget, totals: LinkTotals): Promise<void>;
  clearLink(item: ItemTarget): Promise<void>;
  /** Jira's admin webhook is made by a Jira admin from what the dashboard shows; monday.com's are made here, one per board and event. */
  registerWebhooks(containers: ContainerRef[], url: string): Promise<void>;
  removeWebhooks(containers: ContainerRef[]): Promise<void>;
  budget(): Budget;
}
