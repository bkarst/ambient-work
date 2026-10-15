// The monday.com adapter (spec/pms-integration.md § monday.com), on a member's (or, once they can
// write, a service user's) API token. Written against the responses captured on Oct 15, 2026
// (test/fixtures/monday-2026-10-captured-2026-10-15.json, monday-webhooks-…) and the published
// 2026-10 schema, whose findings it follows:
//   - the API answers 200 when a query fails; the errors are in the body (InvalidItemIdException
//     for an item that is gone), and a bad token is HTTP 401 NOT_AUTHENTICATED;
//   - no header reports the daily call cap, so the adapter counts its calls against the cap of the
//     account's tier (1,000 a day on Free, Basic and Standard);
//   - a status column's value says is_done; a people column's text is the names;
//   - items can be ordered by `__last_updated__`, across every connected board in one call, so a
//     poll costs one call however many boards there are, and polls are spaced to fit the cap;
//   - a webhook listing does not say who made each webhook, so the ids made here are returned and kept.
import type { PushSettings, TaskStatus, WorkItemStatus } from "@ambiently/db";
import { LINK_DEBOUNCE_MS, StaticToken, ToolError, type Adapter, type ItemFields, type PushContainer, type PushRequirements, type TokenSource, type Budget, type ContainerFields, type ContainerRef, type ItemTarget, type LinkTotals, type NormalizedEvent, type Pacing, type WorkItemRef } from "./adapter";
import { failureFor, retryAfter, send } from "./http";
import { containerMarker } from "./keys";
import { linkText } from "./text";

export const MONDAY_API_VERSION = "2026-10";
const API = "https://api.monday.com/v2";
/** The events a connected board's webhooks report: renames, column changes, deletions and archiving. */
export const MONDAY_EVENTS = ["change_name", "change_column_value", "item_deleted", "item_archived"] as const;
/** Calls a day by account tier (spec: Rate limits). An unknown tier is counted as the smallest. */
const DAILY_CAP: Record<string, number> = { free: 1000, basic: 1000, standard: 1000, pro: 10_000, enterprise: 25_000 };
const FIRST_POLL_MS = 15 * 60_000;
const MAX_PAGES = 10;

export interface MondayOptions {
  /** Where the access token comes from: the connection's OAuth tokens (oauth.ts). */
  tokens?: TokenSource;
  /** Without `tokens`, a personal API token: the test harness and captures connect this way. */
  credential?: string;
  /** What the adapter's counters are kept under: the connection's id. */
  connectionKey: string;
  fetch?: typeof fetch;
  apiVersion?: string;
}

interface Usage {
  day: string;
  calls: number;
  cap: number | null;
  lastPollAt: number;
}
/** Calls counted per connection and UTC day, the cap of its tier, and when it last polled. Per process: two workers each count their own. */
const usage = new Map<string, Usage>();

interface MondayItem {
  id: string;
  name: string;
  state?: string;
  updated_at?: string;
  url?: string;
  board?: { id: string };
  column_values?: { id: string; type: string; text?: string | null; label?: string | null; is_done?: boolean | null }[];
}

const ITEM_FIELDS = "id name state updated_at url board { id } column_values(ids: $cols) { id type text ... on StatusValue { label is_done } }";
const toDay = (d = new Date()) => d.toISOString().slice(0, 10);

export class MondayAdapter implements Adapter {
  readonly tool = "monday" as const;
  private readonly tokens: TokenSource;
  private readonly key: string;
  private readonly fetcher: typeof fetch;
  private readonly version: string;

  constructor(o: MondayOptions) {
    if (!o.tokens && !o.credential?.trim()) throw new ToolError("auth", "a monday.com credential is an API token");
    this.tokens = o.tokens ?? new StaticToken(o.credential!.trim());
    this.key = o.connectionKey;
    this.fetcher = o.fetch ?? fetch;
    this.version = o.apiVersion ?? MONDAY_API_VERSION;
  }

  private usage(): Usage {
    let u = usage.get(this.key);
    if (!u) usage.set(this.key, (u = { day: toDay(), calls: 0, cap: null, lastPollAt: 0 }));
    if (u.day !== toDay()) Object.assign(u, { day: toDay(), calls: 0 });
    return u;
  }

  /** One GraphQL call. Every call counts against the day's cap, failed ones too (monday counts them). */
  private async gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const u = this.usage();
    if (u.cap !== null && u.calls >= u.cap) throw new ToolError("budget", `the day's ${u.cap} monday.com calls are spent`, msUntilMidnightUtc());
    u.calls++;
    const post = (token: string) => send(this.fetcher, API, {
      method: "POST",
      headers: { authorization: token, "API-Version": this.version, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    let res = await post(await this.tokens.token());
    // An app's access token that ran out early is renewed once; the retry counts as a call too.
    if (res.status === 401 && this.tokens.kind === "oauth") {
      u.calls++;
      res = await post(await this.tokens.renew());
    }
    const text = await res.text();
    let body: { data?: T; errors?: { message?: string; extensions?: { code?: string; retry_in_seconds?: number } }[]; error_code?: string; error_message?: string } = {};
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      // not JSON
    }
    const errors = body.errors ?? (body.error_message ? [{ message: body.error_message, extensions: { code: body.error_code } }] : []);
    if (!res.ok || errors.length) {
      const code = errors[0]?.extensions?.code ?? "";
      const message = errors.map((e) => e.message).filter(Boolean).join("; ") || `HTTP ${res.status}`;
      const wait = errors[0]?.extensions?.retry_in_seconds ? errors[0].extensions.retry_in_seconds * 1000 : retryAfter(res);
      throw new ToolError(failureOf(res.status, code, message), `monday.com: ${message}`, wait);
    }
    return body.data as T;
  }

  /** The account's tier sets the day's cap; it is read once per process and connection. */
  private async cap(): Promise<number | null> {
    const u = this.usage();
    if (u.cap === null) {
      const r = await this.gql<{ me: { account: { tier?: string | null } } }>("query { me { account { tier } } }");
      u.cap = DAILY_CAP[r.me.account.tier ?? ""] ?? 1000;
    }
    return u.cap;
  }

  private ref(i: MondayItem, fields: ContainerFields | undefined): WorkItemRef {
    const values = new Map((i.column_values ?? []).map((v) => [v.id, v]));
    const status = fields?.statusField ? values.get(fields.statusField) : undefined;
    const people = fields?.assigneeField ? values.get(fields.assigneeField) : undefined;
    const boardId = i.board?.id ?? "";
    return {
      externalId: i.id,
      containerExternalId: boardId,
      reference: i.id,
      url: i.url ?? `https://view.monday.com/${boardId}/pulses/${i.id}`,
      title: i.name,
      statusCategory: (status?.is_done ? "done" : "open") as WorkItemStatus,
      statusLabel: status?.label ?? status?.text ?? null,
      assignees: people?.text ? people.text.split(",").map((n) => n.trim()).filter(Boolean) : [],
      updatedAt: i.updated_at ? new Date(i.updated_at) : null,
      deleted: i.state === "deleted" || i.state === "archived",
    };
  }

  /** The column ids worth reading: each container's status and assignee columns. */
  private cols(containers: (ContainerRef & ContainerFields)[]): string[] {
    return [...new Set(containers.flatMap((c) => [c.statusField, c.assigneeField]).filter((x): x is string => !!x))];
  }

  async testCredential() {
    const r = await this.gql<{ me: { account: { id: string; slug: string; tier?: string | null } } }>("query { me { account { id slug tier } } }");
    this.usage().cap = DAILY_CAP[r.me.account.tier ?? ""] ?? 1000;
    return { tenantId: String(r.me.account.id), name: r.me.account.slug };
  }

  async listContainers(): Promise<ContainerRef[]> {
    const out: ContainerRef[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const r = await this.gql<{ boards: { id: string; name: string; type?: string; columns: { id: string; title: string; type: string }[] }[] }>(
        "query ($page: Int!) { boards(limit: 100, page: $page, state: active) { id name type columns { id title type } } }",
        { page },
      );
      for (const b of r.boards) {
        // Subitem boards and documents are not where work items are tracked.
        if (b.type && b.type !== "board") continue;
        out.push({
          externalId: String(b.id), key: null, name: b.name,
          fields: b.columns.map((c) => ({ id: c.id, name: c.title, type: c.type === "status" ? "status" : c.type === "people" || c.type === "multiple-person" ? "people" : c.type === "link" ? "link" : "other" })),
        });
      }
      if (r.boards.length < 100) break;
    }
    return out;
  }

  async fetchWorkItems(references: string[], containers: (ContainerRef & ContainerFields)[]): Promise<WorkItemRef[]> {
    const boards = new Map(containers.map((c) => [c.externalId, c]));
    // monday.com item ids are long numbers; anything else names nothing here.
    const ids = [...new Set(references.map((r) => r.trim()).filter((r) => /^\d{6,16}$/.test(r)))];
    const out: WorkItemRef[] = [];
    for (let i = 0; i < ids.length; i += 100) {
      const r = await this.gql<{ items: MondayItem[] }>(`query ($ids: [ID!], $cols: [String!]) { items(ids: $ids, limit: 100) { ${ITEM_FIELDS} } }`, { ids: ids.slice(i, i + 100), cols: this.cols(containers) });
      for (const item of r.items) {
        const board = boards.get(item.board?.id ?? "");
        if (board && item.state !== "deleted") out.push(this.ref(item, board));
      }
    }
    return out;
  }

  async openWorkItems(container: ContainerRef & ContainerFields, since: Date): Promise<WorkItemRef[]> {
    const items = await this.recent([container], 100);
    return items.filter((i) => !i.deleted && i.statusCategory !== "done" && (!i.updatedAt || i.updatedAt >= since));
  }

  /** Each board's most recently updated items, newest first, in one call. */
  private async recent(containers: (ContainerRef & ContainerFields)[], limit: number): Promise<WorkItemRef[]> {
    if (!containers.length) return [];
    const boards = new Map(containers.map((c) => [c.externalId, c]));
    const r = await this.gql<{ boards: { id: string; items_page: { items: MondayItem[] } }[] }>(
      `query ($boards: [ID!], $cols: [String!], $limit: Int!) { boards(ids: $boards) { id items_page(limit: $limit, query_params: { order_by: [{ column_id: "__last_updated__", direction: desc }] }) { items { ${ITEM_FIELDS} } } } }`,
      { boards: [...boards.keys()], cols: this.cols(containers), limit },
    );
    return r.boards.flatMap((b) => b.items_page.items.map((i) => this.ref({ ...i, board: i.board ?? { id: String(b.id) } }, boards.get(String(b.id)))));
  }

  async searchWorkItems(query: string, containers: (ContainerRef & ContainerFields)[]): Promise<WorkItemRef[]> {
    const q = query.trim();
    if (!q || !containers.length) return [];
    const boards = new Map(containers.map((c) => [c.externalId, c]));
    // monday's search is fuzzy and its index lags: these are candidates for a person to choose from, never a match.
    const r = await this.gql<{ search: { items: { results: { id: string; live_data: MondayItem | null }[] } } }>(
      `query ($q: String!, $boards: [ID!], $cols: [String!]) { search { items(query: $q, board_ids: $boards, limit: 20) { results { id live_data { ${ITEM_FIELDS} } } } } }`,
      { q, boards: [...boards.keys()], cols: this.cols(containers) },
    );
    return r.search.items.results.flatMap((x) => (x.live_data && x.live_data.state !== "deleted" ? [this.ref(x.live_data, boards.get(x.live_data.board?.id ?? ""))] : []));
  }

  /**
   * Polling: every connected board's recently updated items, in one call. Polls are spaced so that
   * a day of them uses about a tenth of the cap: every 15 minutes on a 1,000-call account, every
   * 2 on a 10,000-call one. A poll that comes sooner returns nothing and keeps its cursor.
   */
  async changesSince(cursor: Record<string, unknown>, containers: (ContainerRef & ContainerFields)[]) {
    const now = Date.now();
    const u = this.usage();
    const cap = await this.cap();
    const interval = cap ? pollInterval(cap) : FIRST_POLL_MS;
    if (u.lastPollAt && now - u.lastPollAt < interval) return { events: [], cursor };
    u.lastPollAt = now;
    const since = typeof cursor.since === "string" ? new Date(cursor.since).getTime() - 60_000 : now - FIRST_POLL_MS;
    const items = await this.recent(containers, 50);
    const events: NormalizedEvent[] = items
      .filter((i) => (i.updatedAt?.getTime() ?? 0) >= since)
      .map((item) => (item.deleted
        ? { kind: "work_item_deleted", containerExternalId: item.containerExternalId, externalId: item.externalId, actor: null }
        : { kind: "work_item_changed", containerExternalId: item.containerExternalId, item, actor: null, changedFields: [] }));
    return { events, cursor: { since: new Date(now).toISOString() } };
  }

  private linkColumn(item: ItemTarget): string {
    if (!item.linkField) throw new ToolError("refused", "this board has no link column chosen for Ambiently's link: pick one in Settings → Integrations");
    return item.linkField;
  }

  async writeLink(item: ItemTarget, totals: LinkTotals): Promise<void> {
    const column = this.linkColumn(item);
    await this.gql("mutation ($board: ID!, $item: ID!, $values: JSON!) { change_multiple_column_values(board_id: $board, item_id: $item, column_values: $values) { id } }", {
      board: item.containerExternalId, item: item.externalId, values: JSON.stringify({ [column]: { url: totals.url, text: linkText(totals) } }),
    });
  }

  async clearLink(item: ItemTarget): Promise<void> {
    const column = this.linkColumn(item);
    try {
      await this.gql("mutation ($board: ID!, $item: ID!, $values: JSON!) { change_multiple_column_values(board_id: $board, item_id: $item, column_values: $values) { id } }", {
        board: item.containerExternalId, item: item.externalId, values: JSON.stringify({ [column]: null }),
      });
    } catch (err) {
      // An item that is gone has no link left to clear.
      if (!(err instanceof ToolError && err.failure === "not_found")) throw err;
    }
  }

  /** The text of a pushed item's description column: the description, then the task's link. */
  private static description(fields: ItemFields): string {
    return [fields.description?.trim(), fields.url ? `Agent work in Ambiently: ${fields.url}` : ""].filter(Boolean).join("\n\n");
  }

  /** The column values push mode writes: the name, the mapped status label, the description column, and (with `link`) the link column. */
  private static values(target: ContainerFields & { pushSettings: PushSettings }, fields: ItemFields, link?: LinkTotals): Record<string, unknown> {
    const v: Record<string, unknown> = {};
    if (fields.title !== undefined) v.name = fields.title.slice(0, 255);
    const label = fields.status ? target.pushSettings.statusMap?.[fields.status] : undefined;
    if (label && target.statusField) v[target.statusField] = { label };
    if (fields.description !== undefined && target.pushSettings.descriptionField) v[target.pushSettings.descriptionField] = { text: MondayAdapter.description(fields) };
    if (link && target.linkField) v[target.linkField] = { url: link.url, text: linkText(link) };
    return v;
  }

  /** Push mode: an item for a token task in the chosen group, with its name, status label, description column and (given) its link, in one call. */
  async createWorkItem(container: PushContainer, fields: ItemFields & { title: string }, link?: LinkTotals): Promise<WorkItemRef & { linkWritten: boolean }> {
    const { name, ...columns } = MondayAdapter.values(container, fields, link);
    const r = await this.gql<{ create_item: { id: string; name: string; url?: string; board?: { id: string } } }>(
      "mutation ($board: ID!, $group: String, $name: String!, $values: JSON) { create_item(board_id: $board, group_id: $group, item_name: $name, column_values: $values, create_labels_if_missing: false) { id name url board { id } } }",
      { board: container.externalId, group: container.pushSettings.groupId ?? null, name: name as string, values: JSON.stringify(columns) },
    );
    const item = r.create_item;
    const label = fields.status ? container.pushSettings.statusMap?.[fields.status] ?? null : null;
    return {
      externalId: String(item.id), containerExternalId: container.externalId, reference: String(item.id), url: item.url ?? `https://view.monday.com/${container.externalId}/pulses/${item.id}`,
      title: item.name, statusCategory: fields.status === "completed" || fields.status === "deployed" ? "done" : "open", statusLabel: label, assignees: [], updatedAt: new Date(),
      linkWritten: !!link && !!container.linkField,
    };
  }

  /** Push mode: every changed field, and the link when given, in one `change_multiple_column_values`. */
  async updateWorkItem(item: ItemTarget & { pushSettings: PushSettings }, fields: ItemFields, link?: LinkTotals): Promise<{ linkWritten: boolean; statusRefused: boolean }> {
    const values = MondayAdapter.values(item, fields, link);
    if (Object.keys(values).length) {
      await this.gql("mutation ($board: ID!, $item: ID!, $values: JSON!) { change_multiple_column_values(board_id: $board, item_id: $item, column_values: $values) { id } }", {
        board: item.containerExternalId, item: item.externalId, values: JSON.stringify(values),
      });
    }
    return { linkWritten: !!link && !!item.linkField, statusRefused: false };
  }

  /**
   * What switching a board to push mode needs: the group new items go into (the first, suggested),
   * the status column's label for each of Ambiently's statuses (suggested from the labels' names and
   * which are done), and the long-text column for descriptions.
   */
  async pushRequirements(container: ContainerRef & ContainerFields): Promise<PushRequirements> {
    const r = await this.gql<{ boards: { groups: { id: string; title: string }[]; columns: { id: string; title: string; type: string; settings_str?: string }[] }[] }>(
      "query ($board: [ID!]) { boards(ids: $board) { groups { id title } columns { id title type settings_str } } }",
      { board: [container.externalId] },
    );
    const board = r.boards[0];
    if (!board) throw new ToolError("not_found", "the board is gone");
    const status = board.columns.find((c) => c.id === container.statusField) ?? board.columns.find((c) => c.type === "status");
    let labels: string[] = [];
    let done: string[] = [];
    try {
      const settings = JSON.parse(status?.settings_str ?? "{}") as { labels?: Record<string, string>; done_colors?: number[] };
      const entries = Object.entries(settings.labels ?? {}).filter(([, l]) => l.trim());
      labels = entries.map(([, l]) => l);
      done = entries.filter(([id]) => (settings.done_colors ?? []).includes(Number(id))).map(([, l]) => l);
    } catch {
      // no readable settings: the admin maps every status by hand
    }
    const pick = (re: RegExp) => labels.find((l) => re.test(l) && !done.includes(l));
    const working = pick(/work|progress|doing/i) ?? labels.find((l) => !done.includes(l) && !/stuck|block/i.test(l));
    const statusMap: Partial<Record<TaskStatus, string>> = {};
    const planned = pick(/not started|to ?do|backlog|new/i);
    if (planned) statusMap.planned = planned;
    if (working) statusMap.in_progress = statusMap.tested = working;
    if (done[0]) statusMap.completed = statusMap.deployed = done[0];
    return {
      tool: "monday",
      groups: board.groups.map((g) => ({ id: g.id, title: g.title })),
      groupId: board.groups[0]?.id ?? null,
      statusLabels: labels,
      statusMap,
      longTextColumns: board.columns.filter((c) => c.type === "long_text" || c.type === "long-text").map((c) => ({ id: c.id, title: c.title })),
    };
  }

  /**
   * A repository's board: the one Ambiently made for it before (its description carries the marker),
   * or a new public board named after the repository. Either way it gets the status, link and
   * description columns push mode writes, if it lacks them, and push settings suggested from them.
   */
  async ensureContainerFor(repo: string, o: { name: string; avoidKeys: Set<string> }) {
    const marker = containerMarker(repo);
    let id: string | null = null;
    for (let page = 1; page <= MAX_PAGES && !id; page++) {
      const r = await this.gql<{ boards: { id: string; description?: string | null }[] }>("query ($page: Int!) { boards(limit: 100, page: $page, state: active) { id description } }", { page });
      id = r.boards.find((b) => (b.description ?? "").includes(marker))?.id ?? null;
      if (r.boards.length < 100) break;
    }
    const created = !id;
    if (!id) {
      const made = await this.gql<{ create_board: { id: string } }>("mutation ($name: String!, $d: String) { create_board(board_name: $name, board_kind: public, description: $d) { id } }", {
        name: o.name, d: `${marker}. Created by Ambiently for this repository's agent work.`,
      });
      id = String(made.create_board.id);
    }
    const board = (await this.gql<{ boards: { name: string; columns: { id: string; type: string }[] }[] }>("query ($b: [ID!]) { boards(ids: $b) { name columns { id type } } }", { b: [id] })).boards[0];
    const column = async (type: string, title: string) => {
      const found = board.columns.find((c) => c.type === type);
      if (found) return found.id;
      const c = await this.gql<{ create_column: { id: string } }>("mutation ($b: ID!, $t: String!, $ty: ColumnType!) { create_column(board_id: $b, title: $t, column_type: $ty) { id } }", { b: id, t: title, ty: type });
      return c.create_column.id;
    };
    const statusField = await column("status", "Status");
    const linkField = await column("link", "Ambiently");
    const descriptionField = await column("long_text", "Description");
    const assigneeField = board.columns.find((c) => c.type === "people" || c.type === "multiple-person")?.id ?? null;
    const container = { externalId: id, key: null, name: board.name, statusField, linkField, assigneeField };
    const req = await this.pushRequirements(container);
    const pushSettings = req.tool === "monday" && req.groupId ? { groupId: req.groupId, statusMap: req.statusMap, descriptionField } : null;
    return { container, pushSettings, created };
  }

  /** Any member who may create boards can; the app's `boards:write` covers the API. */
  async canCreateContainers(): Promise<string | null> {
    return null;
  }

  async registerWebhooks(containers: ContainerRef[], url: string): Promise<Record<string, string[]>> {
    const made: Record<string, string[]> = {};
    for (const c of containers) {
      made[c.externalId] = [];
      for (const event of MONDAY_EVENTS) {
        const r = await this.gql<{ create_webhook: { id: string } }>("mutation ($board: ID!, $url: String!, $event: WebhookEventType!) { create_webhook(board_id: $board, url: $url, event: $event) { id } }", { board: c.externalId, url, event });
        made[c.externalId].push(String(r.create_webhook.id));
      }
    }
    return made;
  }

  async removeWebhooks(containers: ContainerRef[]): Promise<void> {
    for (const id of containers.flatMap((c) => c.webhookIds ?? [])) {
      await this.gql("mutation ($id: ID!) { delete_webhook(id: $id) { id } }", { id }).catch((err: unknown) => {
        if (!(err instanceof ToolError && (err.failure === "not_found" || err.failure === "refused"))) throw err;
      });
    }
  }

  /**
   * On a 1,000-call account an item's link is refreshed at most hourly and a board's open items are
   * listed at most every 14.4 minutes (as often as it is polled); on larger tiers proportionally more
   * often, down to the debounce. Until the tier is known, the smallest cap is assumed.
   */
  pacing(): Pacing {
    const cap = this.usage().cap ?? 1000;
    return { linkRefreshMs: Math.max(LINK_DEBOUNCE_MS, Math.min(60 * 60_000, Math.round((60 * 60_000 * 1000) / cap))), openItemsMs: pollInterval(cap) };
  }

  budget(): Budget {
    const u = this.usage();
    return { remaining: u.cap === null ? null : Math.max(0, u.cap - u.calls), limit: u.cap };
  }
}

/** The failure a monday.com response stands for: its HTTP status first, then the error code in the body. */
function failureOf(status: number, code: string, message: string): ToolError["failure"] {
  if (status !== 200) return failureFor(status);
  if (code === "NOT_AUTHENTICATED" || /not authenticated|invalid token/i.test(message)) return "auth";
  if (code === "DAILY_LIMIT_EXCEEDED") return "budget";
  if (/COMPLEXITY|RATE_LIMIT|maxConcurrency|IP_RATE_LIMIT/i.test(code)) return "rate_limited";
  if (/InvalidItemId|InvalidBoardId|ResourceNotFound|not found/i.test(`${code} ${message}`)) return "not_found";
  return "refused";
}

function msUntilMidnightUtc(now = new Date()): number {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return next - now.getTime();
}

/** Polls spaced so that a day of them uses a tenth of the cap. */
const pollInterval = (cap: number) => Math.max(60_000, Math.round((24 * 60 * 60_000) / (cap / 10)));

/** Tests: forget counted calls, caps and poll times. */
export function resetMondayState(): void {
  usage.clear();
}
