// An in-process stand-in for a tool (spec/pms-integration.md § Testing strategy, Fakes and
// fixtures): it keeps the state a Jira site, a monday.com account or a GitHub organization would
// (containers, items, the links written, webhooks), fails on demand, and counts every call and
// keeps every request, for the budget and privacy checks. The tests drive it, and with
// AMBIENT_PMS_FAKE=1 the worker and dashboard run against it in development. Its shapes are the
// documented ones until stage 1 captures replace them.
import type { PmsTool, PushSettings, TaskStatus, WorkItemStatus } from "@ambiently/db";
import { ToolError, type Adapter, type ItemFields, type PushContainer, type PushRequirements, type Budget, type ContainerFields, type ContainerRef, type ItemTarget, type LinkTotals, type NormalizedEvent, type ToolFailure, type WorkItemRef, type Pacing } from "./adapter";
import { containerMarker, projectKeyCandidates } from "./keys";
import { linkText } from "./text";

export interface FakeItem {
  externalId: string;
  containerExternalId: string;
  reference: string;
  title: string;
  statusCategory: WorkItemStatus;
  statusLabel: string | null;
  assignees: string[];
  updatedAt: Date;
  deleted: boolean;
}

export interface FakeCall {
  op: string;
  /** Everything the request carried, for the privacy check: no prompt or reply may ever appear here. */
  body: unknown;
}

/** One tool's whole state, shared by every adapter instance made for it. */
export class FakeTool {
  readonly containers = new Map<string, ContainerRef>();
  readonly items = new Map<string, FakeItem>();
  /** What Ambiently wrote, by item: the link's URL and text. */
  readonly links = new Map<string, { url: string; text: string }>();
  readonly webhooks: { id: string; containerExternalId: string; url: string }[] = [];
  readonly calls: FakeCall[] = [];
  private failing: { failure: ToolFailure; remaining: number; retryAfterMs: number | null } | null = null;
  private budgetLeft: number | null = null;
  /** How sparingly the tool asks to be used (monday.com's, in a test); without it, the defaults. */
  pacing: Pacing | null = null;
  /** The sites an authorization reaches (Jira's); without it, the tenant alone. */
  sites: { id: string; host: string; name: string }[] | null = null;
  /** Push mode: the fields a Jira project requires on create, which the switch has to supply. */
  requiredOnCreate: { id: string; name: string; kind: "text" | "option" | "unsupported"; options?: { id: string; value: string }[] }[] = [];
  /** Why the connection cannot create projects or boards (no admin rights); null when it can. */
  cannotCreate: string | null = null;
  /** Push mode: statuses the workflow refuses to move an item into. */
  readonly refusedStatuses = new Set<TaskStatus>();
  private created = 0;

  /** Push mode: the next id and reference for an item created here. */
  nextCreated(containerKey: string | null): { externalId: string; reference: string } {
    this.created++;
    if (this.tool === "jira") return { externalId: String(20000 + this.created), reference: `${containerKey ?? "FAKE"}-${900 + this.created}` };
    const id = String(9000000000 + this.created);
    return { externalId: id, reference: id };
  }

  constructor(
    readonly tool: PmsTool,
    readonly tenant = { tenantId: `${tool}-fake`, name: `${tool}.fake` },
  ) {}

  addContainer(c: ContainerRef): this {
    this.containers.set(c.externalId, c);
    return this;
  }

  /** Adds or updates an item, as a person in the tool would. Polling (`changesSince`) finds it by its update time. */
  put(item: Partial<FakeItem> & { externalId: string; containerExternalId: string; title: string }): FakeItem {
    const prev = this.items.get(item.externalId);
    const next: FakeItem = {
      reference: item.reference ?? prev?.reference ?? (this.tool === "jira" ? `${this.containers.get(item.containerExternalId)?.key ?? "X"}-${item.externalId}` : this.tool === "github" ? `#${item.externalId}` : item.externalId),
      statusCategory: item.statusCategory ?? prev?.statusCategory ?? "open",
      statusLabel: item.statusLabel ?? prev?.statusLabel ?? null,
      assignees: item.assignees ?? prev?.assignees ?? [],
      updatedAt: item.updatedAt ?? new Date(),
      deleted: item.deleted ?? false,
      ...item,
    } as FakeItem;
    this.items.set(next.externalId, next);
    return next;
  }

  delete(externalId: string): void {
    const item = this.items.get(externalId);
    if (item) this.put({ ...item, deleted: true, updatedAt: new Date() });
  }

  /** Makes the next `times` calls fail this way. */
  fail(failure: ToolFailure, times = 1, retryAfterMs: number | null = null): this {
    this.failing = { failure, remaining: times, retryAfterMs };
    return this;
  }

  /** How many calls the tool allows before answering "budget": monday.com's daily cap. */
  setBudget(calls: number | null): this {
    this.budgetLeft = calls;
    return this;
  }

  ref(i: FakeItem): WorkItemRef {
    const base = this.tool === "jira" ? `https://${this.tenant.name}/browse/${i.reference}` : this.tool === "monday" ? `https://view.monday.com/${i.containerExternalId}/pulses/${i.externalId}` : `https://github.com/${i.containerExternalId}/issues/${i.externalId}`;
    return { externalId: i.externalId, containerExternalId: i.containerExternalId, reference: i.reference, url: base, title: i.title, statusCategory: i.statusCategory, statusLabel: i.statusLabel, assignees: i.assignees, updatedAt: i.updatedAt, deleted: i.deleted };
  }

  /** Counts a call, and throws when told to fail or when the budget is spent. */
  call(op: string, body: unknown = null): void {
    this.calls.push({ op, body });
    if (this.failing && this.failing.remaining > 0) {
      this.failing.remaining--;
      const f = this.failing;
      if (!f.remaining) this.failing = null;
      throw new ToolError(f.failure, `${this.tool} fake: ${f.failure}`, f.retryAfterMs);
    }
    if (this.budgetLeft !== null) {
      if (this.budgetLeft <= 0) throw new ToolError("budget", `${this.tool} fake: daily call budget spent`, 60 * 60_000);
      this.budgetLeft--;
    }
  }

  budget(): Budget {
    return { remaining: this.budgetLeft, limit: this.budgetLeft === null ? null : 1000 };
  }
}

/** The adapter over a fake tool's state. */
export class FakeAdapter implements Adapter {
  readonly tool: PmsTool;
  constructor(readonly fake: FakeTool) {
    this.tool = fake.tool;
  }

  async testCredential() {
    this.fake.call("testCredential");
    return this.fake.tenant;
  }

  async listContainers() {
    this.fake.call("listContainers");
    return [...this.fake.containers.values()];
  }

  async fetchWorkItems(references: string[], containers: ContainerRef[]) {
    this.fake.call("fetchWorkItems", { references, containers: containers.map((c) => c.externalId) });
    const allowed = new Set(containers.map((c) => c.externalId));
    const wanted = new Set(references.map((r) => r.toUpperCase()));
    return [...this.fake.items.values()].filter((i) => !i.deleted && allowed.has(i.containerExternalId) && wanted.has(i.reference.toUpperCase())).map((i) => this.fake.ref(i));
  }

  async openWorkItems(container: ContainerRef & ContainerFields, since: Date) {
    this.fake.call("openWorkItems", { container: container.externalId, since });
    return [...this.fake.items.values()]
      .filter((i) => !i.deleted && i.containerExternalId === container.externalId && i.statusCategory !== "done" && i.updatedAt >= since)
      .slice(0, 50)
      .map((i) => this.fake.ref(i));
  }

  async searchWorkItems(query: string, containers: ContainerRef[]) {
    this.fake.call("searchWorkItems", { query, containers: containers.map((c) => c.externalId) });
    const allowed = new Set(containers.map((c) => c.externalId));
    const q = query.toLowerCase();
    return [...this.fake.items.values()]
      .filter((i) => !i.deleted && allowed.has(i.containerExternalId) && (i.title.toLowerCase().includes(q) || i.reference.toLowerCase() === q))
      .slice(0, 20)
      .map((i) => this.fake.ref(i));
  }

  async changesSince(cursor: Record<string, unknown>, containers: (ContainerRef & ContainerFields)[]) {
    this.fake.call("changesSince", { cursor, containers: containers.map((c) => c.externalId) });
    const allowed = new Set(containers.map((c) => c.externalId));
    const from = typeof cursor.seq === "number" ? cursor.seq : 0;
    // Everything in the fake is numbered by when it changed; polling replays what came after the cursor.
    const events = [...this.fake.items.values()]
      .filter((i) => allowed.has(i.containerExternalId) && i.updatedAt.getTime() > from)
      .map<NormalizedEvent>((i) => (i.deleted
        ? { kind: "work_item_deleted", containerExternalId: i.containerExternalId, externalId: i.externalId, actor: null }
        : { kind: "work_item_changed", containerExternalId: i.containerExternalId, item: this.fake.ref(i), actor: null, changedFields: [] }));
    const seq = Math.max(from, ...[...this.fake.items.values()].map((i) => i.updatedAt.getTime()));
    return { events, cursor: { seq } };
  }

  async writeLink(item: ItemTarget, totals: LinkTotals) {
    this.fake.call("writeLink", { item: item.externalId, totals });
    if (!this.fake.items.has(item.externalId)) throw new ToolError("not_found", `${this.tool} fake: no item ${item.externalId}`);
    this.fake.links.set(item.externalId, { url: totals.url, text: linkText(totals) });
  }

  async clearLink(item: ItemTarget) {
    this.fake.call("clearLink", { item: item.externalId });
    this.fake.links.delete(item.externalId);
  }

  async registerWebhooks(containers: ContainerRef[], url: string) {
    this.fake.call("registerWebhooks", { containers: containers.map((c) => c.externalId), url });
    const made: Record<string, string[]> = {};
    for (const c of containers) {
      const id = `wh-${this.fake.webhooks.length + 1}`;
      this.fake.webhooks.push({ id, containerExternalId: c.externalId, url });
      made[c.externalId] = [id];
    }
    return made;
  }

  async removeWebhooks(containers: ContainerRef[]) {
    this.fake.call("removeWebhooks", { containers: containers.map((c) => c.externalId) });
    const gone = new Set(containers.flatMap((c) => c.webhookIds ?? []));
    for (let i = this.fake.webhooks.length - 1; i >= 0; i--) if (gone.has(this.fake.webhooks[i].id)) this.fake.webhooks.splice(i, 1);
  }

  budget() {
    return this.fake.budget();
  }

  pacing(): Pacing {
    return this.fake.pacing ?? { linkRefreshMs: 0, openItemsMs: 5 * 60_000 };
  }

  async createWorkItem(container: PushContainer, fields: ItemFields & { title: string }, link?: LinkTotals): Promise<WorkItemRef & { linkWritten: boolean }> {
    this.fake.call("createWorkItem", { container: container.externalId, fields, settings: container.pushSettings, link: link ? { tasks: link.tasks, tokens: link.tokens, cost: link.cost } : null });
    const missing = this.fake.requiredOnCreate.filter((f) => container.pushSettings.requiredFields?.[f.id] === undefined);
    if (missing.length) throw new ToolError("refused", `${this.tool} fake: ${missing.map((f) => f.name).join(", ")} required`);
    const { externalId, reference } = this.fake.nextCreated(container.key);
    const status = fields.status && !this.fake.refusedStatuses.has(fields.status) ? fields.status : null;
    const item = this.fake.put({
      externalId, reference, containerExternalId: container.externalId, title: fields.title,
      statusCategory: status === "completed" || status === "deployed" ? "done" : status && status !== "planned" ? "in_progress" : "todo",
      statusLabel: status ? (container.pushSettings.statusMap?.[status] ?? status) : null,
    });
    // As on monday.com, where the link column is set in the same call; Jira's remote link is a call of its own.
    const linkWritten = this.tool === "monday" && !!link && !!container.linkField;
    if (linkWritten) this.fake.links.set(externalId, { url: link!.url, text: linkText(link!) });
    return { ...this.fake.ref(item), linkWritten };
  }

  async updateWorkItem(target: ItemTarget & { pushSettings: PushSettings }, fields: ItemFields, link?: LinkTotals) {
    this.fake.call("updateWorkItem", { item: target.externalId, fields, link: link ? { tasks: link.tasks, tokens: link.tokens, cost: link.cost } : null });
    const item = this.fake.items.get(target.externalId);
    if (!item) throw new ToolError("not_found", `${this.tool} fake: no item ${target.externalId}`);
    const refused = !!fields.status && this.fake.refusedStatuses.has(fields.status);
    this.fake.put({
      ...item,
      title: fields.title ?? item.title,
      ...(fields.status && !refused
        ? { statusCategory: fields.status === "completed" || fields.status === "deployed" ? "done" : fields.status === "planned" ? "todo" : "in_progress", statusLabel: target.pushSettings.statusMap?.[fields.status] ?? fields.status }
        : {}),
      updatedAt: new Date(),
    });
    // monday.com writes the link in the same call; Jira writes it on its own.
    const linkWritten = this.tool === "monday" && !!link;
    if (linkWritten) this.fake.links.set(target.externalId, { url: link!.url, text: linkText(link!) });
    return { linkWritten, statusRefused: refused };
  }

  async ensureContainerFor(repo: string, o: { name: string; avoidKeys: Set<string> }) {
    this.fake.call("ensureContainerFor", { repo, name: o.name, avoid: [...o.avoidKeys].sort() });
    if (this.fake.cannotCreate) throw new ToolError("refused", this.fake.cannotCreate);
    const marker = containerMarker(repo);
    const existing = [...this.fake.containers.values()].find((c) => (c as ContainerRef & { description?: string }).description === marker);
    if (existing) return { container: existing, pushSettings: this.pushSettingsFor(), created: false };
    const taken = new Set([...o.avoidKeys, ...[...this.fake.containers.values()].map((c) => c.key).filter((k): k is string => !!k)]);
    const key = this.tool === "jira" ? projectKeyCandidates(repo, taken)[0] : null;
    const externalId = this.tool === "jira" ? String(30000 + this.fake.containers.size) : String(5000000000 + this.fake.containers.size);
    const container = { externalId, key, name: o.name, description: marker, ...(this.tool === "monday" ? { statusField: "status", linkField: "link" } : {}) };
    this.fake.addContainer(container);
    return { container, pushSettings: this.pushSettingsFor(), created: true };
  }

  private pushSettingsFor(): PushSettings {
    return this.tool === "jira" ? { issueType: "10002" } : { groupId: "topics", statusMap: { in_progress: "Working on it", tested: "Working on it", completed: "Done", deployed: "Done" }, descriptionField: "long_text" };
  }

  async canCreateContainers() {
    this.fake.call("canCreateContainers");
    return this.fake.cannotCreate;
  }

  async pushRequirements(): Promise<PushRequirements> {
    this.fake.call("pushRequirements");
    if (this.tool === "monday") {
      return {
        tool: "monday", groups: [{ id: "topics", title: "New work" }], groupId: "topics", statusLabels: ["Not Started", "Working on it", "Done", "Stuck"],
        statusMap: { planned: "Not Started", in_progress: "Working on it", tested: "Working on it", completed: "Done", deployed: "Done" }, longTextColumns: [{ id: "long_text", title: "Description" }],
      };
    }
    return { tool: "jira", issueTypes: [{ id: "10002", name: "Task" }, { id: "10004", name: "Bug" }], issueType: "10002", requiredFields: this.fake.requiredOnCreate };
  }

  async sites() {
    this.fake.call("sites");
    return this.fake.sites ?? [{ id: this.fake.tenant.tenantId, host: this.fake.tenant.name, name: this.fake.tenant.name }];
  }
}

/** The fakes of a process, one per tool, shared by every connection to that tool. */
export class FakeRegistry {
  private readonly tools = new Map<PmsTool, FakeTool>();

  get(tool: PmsTool): FakeTool {
    let t = this.tools.get(tool);
    if (!t) this.tools.set(tool, (t = new FakeTool(tool)));
    return t;
  }

  adapter(tool: PmsTool): FakeAdapter {
    return new FakeAdapter(this.get(tool));
  }
}

/**
 * A few items to try the dashboard against (AMBIENT_PMS_FAKE=1), matching the seed's boards: a Jira
 * project PAY on the Payments board's repository, a monday.com board for the storefront, and the
 * payments repository's issues on GitHub.
 */
export function seedFakes(fakes: FakeRegistry, now = new Date()): void {
  const jira = fakes.get("jira");
  jira.addContainer({ externalId: "10001", key: "PAY", name: "Payments" }).addContainer({ externalId: "10002", key: "OPS", name: "Operations" });
  // Jira's PAY-1 beside Ambiently's own PAY-1: the replay scenario jiraKeyCollision works on it (deploy/smoke.sh).
  jira.put({ externalId: "10101", containerExternalId: "10001", reference: "PAY-1", title: "Fix receipt rounding", statusCategory: "in_progress", statusLabel: "In Progress", assignees: ["Dana Okafor"], updatedAt: now });
  jira.put({ externalId: "10142", containerExternalId: "10001", reference: "PAY-142", title: "Retry uploads that time out", statusCategory: "in_progress", statusLabel: "In Progress", assignees: ["Dana Okafor"], updatedAt: now });
  jira.put({ externalId: "10150", containerExternalId: "10001", reference: "PAY-150", title: "Rate limit the upload API", statusCategory: "todo", statusLabel: "To Do", assignees: [], updatedAt: now });
  jira.put({ externalId: "10007", containerExternalId: "10001", reference: "PAY-7", title: "Webhook retries with backoff", statusCategory: "done", statusLabel: "Done", assignees: ["Lee Tanaka"], updatedAt: now });
  jira.put({ externalId: "10203", containerExternalId: "10002", reference: "OPS-203", title: "Flaky login test", statusCategory: "in_progress", statusLabel: "In Progress", assignees: [], updatedAt: now });
  const monday = fakes.get("monday");
  monday.addContainer({ externalId: "4471235", key: null, name: "Storefront roadmap", fields: [{ id: "status", name: "Status", type: "status" }, { id: "person", name: "Owner", type: "people" }, { id: "link", name: "Ambiently", type: "link" }] });
  monday.put({ externalId: "4471235001", containerExternalId: "4471235", title: "Order history pagination", statusCategory: "open", statusLabel: "Working on it", assignees: ["Sam Rivera"], updatedAt: now });
  monday.put({ externalId: "4471235002", containerExternalId: "4471235", title: "Empty state for order history", statusCategory: "open", statusLabel: "Working on it", assignees: [], updatedAt: now });
  const github = fakes.get("github");
  github.addContainer({ externalId: "acme/payments-api", key: null, name: "acme/payments-api" });
  github.put({ externalId: "12", containerExternalId: "acme/payments-api", reference: "#12", title: "Login test is flaky on CI", statusCategory: "open", statusLabel: "open", assignees: ["dana"], updatedAt: now });
}
