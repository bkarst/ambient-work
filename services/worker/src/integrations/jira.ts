// The Jira Cloud adapter (spec/pms-integration.md § Jira), on the tokens of Ambiently's OAuth app
// (oauth.ts), or a service account's client credentials for the live tests and captures. Written
// against the responses captured on Oct 15, 2026 (test/fixtures/jira-v3-kan-captured-2026-10-15.json,
// jira-v3-ac-…, jira-webhooks-…), whose findings it follows:
//   - every request that is not a GET carries a Content-Type, or Jira refuses it (415);
//   - labels come in the credential's own language unless the request asks for one;
//   - a refused write is read by its `errors` keys, never its messages (they are localized);
//   - the responses report burst limits only, so that is the budget;
//   - JQL names status categories by id (3 is Done): their names are localized too;
//   - a remote link that is not there answers 404 to a read and a delete.
// The app registers one webhook for the connected projects; a service account cannot (Jira answers
// 500), so on one a Jira admin makes an admin webhook by hand instead.
import { createHash } from "node:crypto";
import { ToolError, type TokenSource, type Adapter, type ItemFields, type PushContainer, type PushRequirements, type Budget, type ContainerFields, type ContainerRef, type ItemTarget, type LinkTotals, type NormalizedEvent, type WorkItemRef } from "./adapter";
import { failureFor, retryAfter, send } from "./http";
import { containerMarker, projectKeyCandidates } from "./keys";
import { linkText } from "./text";
import type { TaskStatus, WorkItemStatus } from "@ambiently/db";

const AUTH_URL = "https://auth.atlassian.com/oauth/token";
const RESOURCES_URL = "https://api.atlassian.com/oauth/token/accessible-resources";
const FIELDS = ["summary", "status", "assignee", "updated", "project"];
/** Jira's status category ids, as JQL takes them: their names are localized. */
const DONE_CATEGORY = 3;
const CATEGORY: Record<string, WorkItemStatus> = { new: "todo", indeterminate: "in_progress", done: "done" };
/** Polling's first look back, when it has no cursor (spec: `updated >= -15m`). */
const FIRST_POLL_MINUTES = 15;
const MAX_PAGES = 10;

export interface JiraOptions {
  /** Where the access token comes from: the connection's OAuth tokens (oauth.ts). */
  tokens?: TokenSource;
  /** Without `tokens`, a service account's client id and secret as `id:secret`: the test harness and captures connect this way. */
  credential?: string;
  /** The site's cloud id, once known (the connection's tenant id). Without it, the site is found by `site`, else the first the credential reaches. */
  cloudId?: string | null;
  /** The site's host (acme.atlassian.net), to choose among several and to build browse URLs. */
  site?: string | null;
  fetch?: typeof fetch;
  /** The language labels are asked for in. */
  language?: string;
}

interface Token {
  value: string;
  expiresAt: number;
}
/**
 * Tokens last an hour; one is kept per credential and asked for again a minute before it runs out.
 * Keyed by the client id and a hash of the secret: keyed by the id alone, a wrong secret would be
 * answered from a token the right one got, and a credential test would pass that should fail.
 */
const tokens = new Map<string, Token>();
/** What the last responses said of the burst limit, per site. */
const budgets = new Map<string, Budget>();

interface JiraIssue {
  id: string;
  key: string;
  fields: {
    summary?: string;
    updated?: string;
    project?: { id: string; key: string };
    status?: { name?: string; statusCategory?: { key?: string } };
    assignee?: { displayName?: string } | null;
  };
}

/** Text for JQL's string literals. */
const quote = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** The status category each of Ambiently's statuses moves a pushed issue into (spec: What push mode writes). */
const PUSH_CATEGORY: Record<TaskStatus, "new" | "indeterminate" | "done"> = { planned: "new", in_progress: "indeterminate", tested: "indeterminate", completed: "done", deployed: "done" };
/** Fields Ambiently fills itself on create, or Jira fills: never asked of the admin. */
const FILLED_FIELDS = new Set(["summary", "project", "issuetype", "reporter", "description", "labels"]);
/** The label on every issue push mode creates, so people can find what Ambiently made. */
export const PUSH_LABEL = "ambiently";

/**
 * A description in Atlassian Document Format: its paragraphs, a line break within one as ADF's
 * `hardBreak` (a text node carries no newline), then a link to the task in Ambiently.
 */
export function toAdf(text: string, url?: string): unknown {
  const paragraphs: unknown[] = text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean)
    .map((p) => ({ type: "paragraph", content: p.split("\n").flatMap((line, i) => [...(i ? [{ type: "hardBreak" }] : []), ...(line.trim() ? [{ type: "text", text: line.trimEnd() }] : [])]) }));
  if (url) paragraphs.push({ type: "paragraph", content: [{ type: "text", text: "Agent work in Ambiently", marks: [{ type: "link", attrs: { href: url } }] }] });
  return { type: "doc", version: 1, content: paragraphs.length ? paragraphs : [{ type: "paragraph", content: [] }] };
}

/** The template of a team-managed Kanban project ("next-gen"; checked against a real site on Oct 15, 2026). */
const TEAM_MANAGED_KANBAN = "com.pyxis.greenhopper.jira:gh-simplified-agility-kanban";

/** What Ambiently's webhook on a site listens for, filtered to the connected projects. */
export const JIRA_EVENTS = ["jira:issue_created", "jira:issue_updated", "jira:issue_deleted"];

/**
 * A service account's OAuth 2.0 client credentials: Atlassian issues a token for an hour. The
 * dashboard connects through Ambiently's app instead (oauth.ts); this serves the live tests and the
 * captures, which run without a person to click through a consent screen.
 */
export class ClientCredentials implements TokenSource {
  readonly kind = "account" as const;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly key: string;

  constructor(credential: string, private readonly fetcher: typeof fetch) {
    const at = credential.indexOf(":");
    if (at <= 0) throw new ToolError("auth", "a Jira service account's credential is its client id and secret, as id:secret");
    this.clientId = credential.slice(0, at).trim();
    this.clientSecret = credential.slice(at + 1).trim();
    this.key = `${this.clientId}:${createHash("sha256").update(this.clientSecret).digest("hex")}`;
  }

  async token(): Promise<string> {
    const cached = tokens.get(this.key);
    if (cached && cached.expiresAt > Date.now() + 60_000) return cached.value;
    const res = await send(this.fetcher, AUTH_URL, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ grant_type: "client_credentials", client_id: this.clientId, client_secret: this.clientSecret, audience: "api.atlassian.com" }),
    });
    const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
    if (!res.ok || !body.access_token) {
      // A refused grant (wrong secret, revoked credential, grant type not enabled) is the credential's failure.
      throw new ToolError(res.status >= 500 ? "unavailable" : "auth", `Atlassian refused the credential: ${body.error ?? res.status}${body.error_description ? ` (${body.error_description})` : ""}`);
    }
    tokens.set(this.key, { value: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 });
    return body.access_token;
  }

  async renew(): Promise<string> {
    tokens.delete(this.key);
    return this.token();
  }
}

export class JiraAdapter implements Adapter {
  readonly tool = "jira" as const;
  private readonly tokens: TokenSource;
  private readonly fetcher: typeof fetch;
  private readonly language: string;
  private cloudId: string | null;
  private site: string | null;

  constructor(o: JiraOptions) {
    this.fetcher = o.fetch ?? fetch;
    this.tokens = o.tokens ?? new ClientCredentials(o.credential ?? "", this.fetcher);
    this.language = o.language ?? "en-US";
    this.cloudId = o.cloudId || null;
    this.site = o.site?.replace(/^https?:\/\//, "").replace(/\/.*$/, "") || null;
  }

  /** Sends with the current token, and once more with a renewed one if Jira refuses it (an access token that ran out early). */
  private async authorized(request: (token: string) => Promise<Response>): Promise<Response> {
    const res = await request(await this.tokens.token());
    return res.status === 401 ? request(await this.tokens.renew()) : res;
  }

  /**
   * The Jira sites the authorization reaches (`accessible-resources`). An entry for another product
   * on the same site shares its id, so only entries granted a Jira scope count.
   */
  async sites(): Promise<{ id: string; host: string; name: string }[]> {
    const res = await this.authorized((token) => send(this.fetcher, RESOURCES_URL, { headers: { authorization: `Bearer ${token}`, accept: "application/json" } }));
    if (!res.ok) throw new ToolError(failureFor(res.status), `listing the sites the authorization reaches: ${res.status}`, retryAfter(res));
    const all = (await res.json()) as { id: string; url: string; name: string; scopes?: string[] }[];
    const out = new Map<string, { id: string; host: string; name: string }>();
    for (const s of all) {
      if (s.scopes && !s.scopes.some((x) => x.includes("jira"))) continue;
      out.set(s.id, { id: s.id, host: s.url.replace(/^https?:\/\//, "").replace(/\/.*$/, ""), name: s.name });
    }
    return [...out.values()];
  }

  /** The site the credential reaches: the connection's, or one chosen by host, or the only one. */
  private async resolveSite(): Promise<{ cloudId: string; site: string }> {
    if (this.cloudId && this.site) return { cloudId: this.cloudId, site: this.site };
    const sites = await this.sites();
    const chosen = sites.find((s) => s.id === this.cloudId) ?? sites.find((s) => this.site && s.host === this.site) ?? (sites.length === 1 ? sites[0] : undefined);
    if (!chosen) {
      // No site at all: nothing was granted to the app (or the service account has no Jira access). Several and none named: the admin picks one.
      throw new ToolError("auth", sites.length ? `the authorization reaches ${sites.length} sites (${sites.map((s) => s.host).join(", ")}); choose the one to connect` : "the authorization reaches no Jira site: grant Ambiently a site on Atlassian's consent screen");
    }
    this.cloudId = chosen.id;
    this.site = chosen.host;
    return { cloudId: this.cloudId, site: this.site };
  }

  /** One call to the site's REST API v3. Returns the parsed body; null for 204 or, with `missingIsNull`, a 404. */
  private async api<T>(method: string, path: string, body?: unknown, o: { missingIsNull?: boolean } = {}): Promise<T | null> {
    const { cloudId } = await this.resolveSite();
    const res = await this.authorized((token) => send(this.fetcher, `https://api.atlassian.com/ex/jira/${cloudId}/rest/api/3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        ...(method !== "GET" ? { "content-type": "application/json" } : {}),
        "X-Force-Accept-Language": "true",
        "Accept-Language": this.language,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
    const remaining = Number(res.headers.get("x-ratelimit-remaining"));
    const limit = Number(res.headers.get("x-ratelimit-limit"));
    if (Number.isFinite(remaining) && res.headers.has("x-ratelimit-remaining")) budgets.set(cloudId, { remaining, limit: Number.isFinite(limit) ? limit : null });
    if (res.status === 404 && o.missingIsNull) return null;
    if (res.status === 204) return null;
    const text = await res.text();
    if (!res.ok) {
      // Error messages are in the credential's language; the keys of `errors` are what a caller can act on.
      let keys: string[] = [];
      try {
        keys = Object.keys((JSON.parse(text) as { errors?: Record<string, string> }).errors ?? {});
      } catch {
        // not JSON
      }
      throw new ToolError(failureFor(res.status), `Jira ${method} ${path.split("?")[0]}: ${res.status}${keys.length ? ` (${keys.join(", ")})` : ""}`, retryAfter(res));
    }
    return (text ? JSON.parse(text) : null) as T | null;
  }

  private ref(i: JiraIssue): WorkItemRef {
    const f = i.fields;
    return {
      externalId: i.id,
      containerExternalId: f.project?.id ?? "",
      reference: i.key,
      url: `https://${this.site}/browse/${i.key}`,
      title: f.summary ?? i.key,
      statusCategory: CATEGORY[f.status?.statusCategory?.key ?? ""] ?? "open",
      statusLabel: f.status?.name ?? null,
      assignees: f.assignee?.displayName ? [f.assignee.displayName] : [],
      updatedAt: f.updated ? new Date(f.updated) : null,
    };
  }

  /** Every issue a JQL query finds, page by page. */
  private async search(jql: string, max = 50): Promise<JiraIssue[]> {
    const out: JiraIssue[] = [];
    let nextPageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES && out.length < max; page++) {
      const r = await this.api<{ issues?: JiraIssue[]; nextPageToken?: string; isLast?: boolean }>("POST", "/search/jql", {
        jql, fields: FIELDS, maxResults: Math.min(100, max - out.length), ...(nextPageToken ? { nextPageToken } : {}),
      });
      out.push(...(r?.issues ?? []));
      if (!r?.nextPageToken || r.isLast) break;
      nextPageToken = r.nextPageToken;
    }
    return out;
  }

  async testCredential() {
    const { cloudId, site } = await this.resolveSite();
    // The site is reachable; this checks that the credential may use Jira on it.
    const me = await this.api<{ accountType?: string }>("GET", "/myself").catch((err: unknown) => {
      if (err instanceof ToolError && err.failure === "refused") throw new ToolError("auth", "the account that authorized Ambiently cannot use Jira on this site");
      throw err;
    });
    void me;
    return { tenantId: cloudId, name: site };
  }

  async listContainers(): Promise<ContainerRef[]> {
    return (await this.projects()).map((p) => ({ externalId: p.id, key: p.key, name: p.name }));
  }

  /** Every project the credential can see, with its description when asked. */
  private async projects(withDescription = false): Promise<{ id: string; key: string; name: string; description?: string }[]> {
    const out: { id: string; key: string; name: string; description?: string }[] = [];
    for (let startAt = 0, page = 0; page < MAX_PAGES; page++) {
      const r = await this.api<{ values: { id: string; key: string; name: string; description?: string }[]; isLast?: boolean }>("GET", `/project/search?maxResults=50&startAt=${startAt}${withDescription ? "&expand=description" : ""}`);
      for (const p of r?.values ?? []) out.push({ id: String(p.id), key: p.key, name: p.name, description: p.description });
      if (!r || r.isLast !== false || !r.values.length) break;
      startAt += r.values.length;
    }
    return out;
  }

  /**
   * A repository's project: the one Ambiently made for it before (its description carries the
   * marker), or a new team-managed Kanban project, led by the person who authorized the app, with
   * the first key not taken in Ambiently or on the site. A name taken on the site gets "(Ambiently)".
   * Push mode needs the project's Task type and no required field Ambiently cannot fill.
   */
  async ensureContainerFor(repo: string, o: { name: string; avoidKeys: Set<string> }) {
    const marker = containerMarker(repo);
    const projects = await this.projects(true);
    const existing = projects.find((p) => (p.description ?? "").includes(marker));
    let container: ContainerRef;
    if (existing) {
      container = { externalId: existing.id, key: existing.key, name: existing.name };
    } else {
      const me = await this.api<{ accountId: string }>("GET", "/myself");
      const taken = new Set([...o.avoidKeys, ...projects.map((p) => p.key)]);
      let name = projects.some((p) => p.name.toLowerCase() === o.name.toLowerCase()) ? `${o.name} (Ambiently)` : o.name;
      let made: { id: string | number; key: string } | null = null;
      for (const key of projectKeyCandidates(repo, taken).slice(0, 10)) {
        try {
          made = await this.api<{ id: string | number; key: string }>("POST", "/project", {
            key, name, projectTypeKey: "software", projectTemplateKey: TEAM_MANAGED_KANBAN, leadAccountId: me?.accountId,
            description: `${marker}. Created by Ambiently for this repository's agent work.`,
          });
          break;
        } catch (err) {
          // A key or name someone took meanwhile: the next key, or the name marked as Ambiently's.
          if (err instanceof ToolError && err.failure === "refused" && /projectKey/.test(err.message)) continue;
          if (err instanceof ToolError && err.failure === "refused" && /projectName/.test(err.message) && !name.endsWith("(Ambiently)")) {
            name = `${o.name} (Ambiently)`;
            continue;
          }
          throw err;
        }
      }
      if (!made) throw new ToolError("refused", `Jira took none of the keys tried for ${repo}`);
      container = { externalId: String(made.id), key: made.key, name };
    }
    const req = await this.pushRequirements(container);
    const pushSettings = req.tool === "jira" && req.requiredFields.length === 0 ? { issueType: req.issueType } : null;
    return { container, pushSettings, created: !existing };
  }

  /** Creating projects needs Jira's Administer Jira permission for the authorizing person, and the app's `manage:jira-configuration`. */
  async canCreateContainers(): Promise<string | null> {
    if (this.tokens.kind !== "oauth") return "only a connection made through Ambiently's Jira app can create projects";
    const perms = await this.api<{ permissions?: Record<string, { havePermission?: boolean }> }>("GET", "/mypermissions?permissions=ADMINISTER");
    if (!perms?.permissions?.ADMINISTER?.havePermission) return "the person who connected Jira is not a Jira administrator, which creating projects needs";
    const { cloudId } = await this.resolveSite();
    const res = await this.authorized((token) => send(this.fetcher, RESOURCES_URL, { headers: { authorization: `Bearer ${token}`, accept: "application/json" } }));
    const sites = res.ok ? ((await res.json()) as { id: string; scopes?: string[] }[]) : [];
    if (!sites.some((s) => s.id === cloudId && s.scopes?.includes("manage:jira-configuration"))) return "the Jira connection was authorized without the permission to create projects: reconnect it";
    return null;
  }

  async fetchWorkItems(references: string[], containers: (ContainerRef & ContainerFields)[]): Promise<WorkItemRef[]> {
    const projects = new Set(containers.map((c) => c.externalId));
    const keys = new Set(containers.map((c) => c.key?.toUpperCase()).filter((k): k is string => !!k));
    // Only keys in a connected project are asked about; a key Jira does not have is simply not returned.
    const wanted = [...new Set(references.map((r) => r.trim().toUpperCase()))].filter((r) => /^[A-Z][A-Z0-9_]+-\d+$/.test(r) && keys.has(r.slice(0, r.lastIndexOf("-"))));
    const out: WorkItemRef[] = [];
    for (let i = 0; i < wanted.length; i += 100) {
      const r = await this.api<{ issues?: JiraIssue[] }>("POST", "/issue/bulkfetch", { issueIdsOrKeys: wanted.slice(i, i + 100), fields: FIELDS });
      for (const issue of r?.issues ?? []) if (projects.has(issue.fields.project?.id ?? "")) out.push(this.ref(issue));
    }
    return out;
  }

  async openWorkItems(container: ContainerRef & ContainerFields, since: Date): Promise<WorkItemRef[]> {
    const minutes = Math.max(1, Math.ceil((Date.now() - since.getTime()) / 60_000));
    const issues = await this.search(`project = ${container.externalId} AND statusCategory != ${DONE_CATEGORY} AND updated >= -${minutes}m ORDER BY updated DESC`, 50);
    return issues.map((i) => this.ref(i));
  }

  async searchWorkItems(query: string, containers: (ContainerRef & ContainerFields)[]): Promise<WorkItemRef[]> {
    const q = query.trim();
    if (!q || !containers.length) return [];
    const issues = await this.search(`project in (${containers.map((c) => c.externalId).join(", ")}) AND text ~ ${quote(q)} ORDER BY updated DESC`, 20);
    return issues.map((i) => this.ref(i));
  }

  async changesSince(cursor: Record<string, unknown>, containers: (ContainerRef & ContainerFields)[]) {
    const now = new Date();
    if (!containers.length) return { events: [], cursor };
    const since = typeof cursor.since === "string" ? new Date(cursor.since) : null;
    // A minute of overlap: an issue updated as the last poll ran is seen again rather than missed (the event store drops repeats).
    const minutes = since ? Math.max(1, Math.ceil((now.getTime() - since.getTime()) / 60_000) + 1) : FIRST_POLL_MINUTES;
    const issues = await this.search(`project in (${containers.map((c) => c.externalId).join(", ")}) AND updated >= -${minutes}m ORDER BY updated ASC`, 500);
    const events: NormalizedEvent[] = issues.map((i) => {
      const item = this.ref(i);
      return { kind: "work_item_changed", containerExternalId: item.containerExternalId, item, actor: null, changedFields: [] };
    });
    return { events, cursor: { since: now.toISOString() } };
  }

  /** The remote link names Ambiently's work item, so writing it again updates it in place. */
  private globalId(item: ItemTarget) {
    return `ambiently:work-item:${item.ambientlyId}`;
  }

  async writeLink(item: ItemTarget, totals: LinkTotals): Promise<void> {
    await this.api("POST", `/issue/${item.externalId}/remotelink`, {
      globalId: this.globalId(item),
      application: { type: "com.ambiently", name: "Ambiently" },
      relationship: "tracked by",
      object: { url: totals.url, title: "Ambiently", summary: linkText(totals) },
    });
  }

  async clearLink(item: ItemTarget): Promise<void> {
    // Already gone (or the issue is) is as good as removed.
    await this.api("DELETE", `/issue/${item.externalId}/remotelink?globalId=${encodeURIComponent(this.globalId(item))}`, undefined, { missingIsNull: true });
  }

  /**
   * Push mode: an issue for a token task, with its summary, description, label and the project's
   * required fields, then moved into its status's category. The site's browse URL names it. Once the
   * issue exists nothing throws: a caller that lost it would create another. A move that failed
   * (not one the workflow refused) leaves the issue in To Do, and the next write tries again.
   */
  async createWorkItem(container: PushContainer, fields: ItemFields & { title: string }): Promise<WorkItemRef & { statusRefused: boolean }> {
    const settings = container.pushSettings;
    if (!settings.issueType) throw new ToolError("refused", "no issue type was chosen when the project was switched to push mode");
    const created = await this.api<{ id: string; key: string }>("POST", "/issue", {
      fields: {
        ...(settings.requiredFields ?? {}),
        project: { id: container.externalId },
        issuetype: { id: settings.issueType },
        summary: fields.title.slice(0, 255),
        description: toAdf(fields.description ?? "", fields.url),
        labels: [PUSH_LABEL],
      },
    });
    if (!created?.id) throw new ToolError("refused", "Jira created no issue");
    let statusLabel: string | null = null;
    let category: WorkItemStatus = "todo";
    let statusRefused = false;
    if (fields.status && PUSH_CATEGORY[fields.status] !== "new") {
      try {
        const moved = await this.transition(created.id, fields.status);
        if (moved.label) statusLabel = moved.label;
        if (moved.refused) statusRefused = true;
        else category = PUSH_CATEGORY[fields.status] === "done" ? "done" : "in_progress";
      } catch {
        // Not moved yet (a burst limit, an outage): the issue stays in To Do until the next write.
      }
    }
    const { site } = await this.resolveSite();
    return { externalId: created.id, containerExternalId: container.externalId, reference: created.key, url: `https://${site}/browse/${created.key}`, title: fields.title, statusCategory: category, statusLabel, assignees: [], updatedAt: new Date(), statusRefused };
  }

  /** Push mode: one edit for the summary and description, and at most one transition. Jira's link is written separately. */
  async updateWorkItem(item: ItemTarget, fields: ItemFields): Promise<{ linkWritten: boolean; statusRefused: boolean }> {
    const edit: Record<string, unknown> = {};
    if (fields.title !== undefined) edit.summary = fields.title.slice(0, 255);
    if (fields.description !== undefined) edit.description = toAdf(fields.description, fields.url);
    if (Object.keys(edit).length) await this.api("PUT", `/issue/${item.externalId}`, { fields: edit });
    const refused = fields.status ? (await this.transition(item.externalId, fields.status)).refused : false;
    return { linkWritten: false, statusRefused: refused };
  }

  /**
   * Moves an issue into the category of Ambiently's status, by the first transition the workflow
   * offers into it. Already there, nothing is done. None offered, or the transition refused (a
   * validator, a required field on its screen): reported as refused, never thrown.
   */
  private async transition(issueId: string, status: TaskStatus): Promise<{ refused: boolean; label: string | null }> {
    const target = PUSH_CATEGORY[status];
    const current = await this.api<{ fields?: { status?: { name?: string; statusCategory?: { key?: string } } } }>("GET", `/issue/${issueId}?fields=status`);
    if (current?.fields?.status?.statusCategory?.key === target) return { refused: false, label: current.fields.status.name ?? null };
    const offered = await this.api<{ transitions?: { id: string; name: string; to?: { name?: string; statusCategory?: { key?: string } } }[] }>("GET", `/issue/${issueId}/transitions`);
    const move = offered?.transitions?.find((t) => t.to?.statusCategory?.key === target);
    if (!move) return { refused: true, label: null };
    try {
      await this.api("POST", `/issue/${issueId}/transitions`, { transition: { id: move.id } });
    } catch (err) {
      if (err instanceof ToolError && (err.failure === "refused" || err.failure === "not_found")) return { refused: true, label: null };
      throw err;
    }
    return { refused: false, label: move.to?.name ?? null };
  }

  /**
   * What switching a project to push mode needs: an issue type (Task, else the first that is not a
   * sub-task), and a value for each field that type requires on create that has no default and that
   * Ambiently does not fill. A field Jira offers no way to fill from a form is unsupported, and the
   * switch is refused naming it.
   */
  async pushRequirements(container: ContainerRef, issueType?: string | null): Promise<PushRequirements> {
    const project = container.key ?? container.externalId;
    const types = (await this.api<{ issueTypes?: { id: string; name: string; untranslatedName?: string; subtask?: boolean }[] }>("GET", `/issue/createmeta/${encodeURIComponent(project)}/issuetypes`))?.issueTypes ?? [];
    const usable = types.filter((t) => !t.subtask);
    const chosen = usable.find((t) => t.id === issueType) ?? usable.find((t) => /^task$/i.test(t.untranslatedName ?? t.name)) ?? usable[0];
    if (!chosen) throw new ToolError("refused", `the ${project} project offers no issue type to create`);
    const meta = (await this.api<{ fields?: { fieldId: string; name: string; required: boolean; hasDefaultValue?: boolean; schema?: { type?: string }; allowedValues?: { id: string; value?: string; name?: string }[] }[] }>(
      "GET", `/issue/createmeta/${encodeURIComponent(project)}/issuetypes/${chosen.id}?maxResults=200`,
    ))?.fields ?? [];
    const requiredFields = meta
      .filter((f) => f.required && !f.hasDefaultValue && !FILLED_FIELDS.has(f.fieldId))
      .map((f) => (f.allowedValues?.length
        ? { id: f.fieldId, name: f.name, kind: "option" as const, options: f.allowedValues.map((v) => ({ id: v.id, value: v.value ?? v.name ?? v.id })) }
        : { id: f.fieldId, name: f.name, kind: f.schema?.type === "string" ? ("text" as const) : ("unsupported" as const) }));
    return { tool: "jira", issueTypes: usable.map((t) => ({ id: t.id, name: t.name })), issueType: chosen.id, requiredFields };
  }

  /**
   * One webhook for the site, filtered to the given projects, registered as Ambiently's app. Its
   * deliveries carry a JWT signed with the app's client secret (deliveries.ts). A service account
   * cannot register one (Jira answers 500, stage 1): then a Jira admin makes an admin webhook from
   * the URL and secret the dashboard shows, and nothing is registered here.
   */
  async registerWebhooks(containers: ContainerRef[], url: string): Promise<Record<string, string[]>> {
    if (this.tokens.kind !== "oauth" || !containers.length) return {};
    const projects = containers.map((c) => quote(c.key ?? c.externalId)).join(", ");
    const r = await this.api<{ webhookRegistrationResult?: { createdWebhookId?: number; errors?: string[] }[] }>("POST", "/webhook", {
      url,
      webhooks: [{ events: JIRA_EVENTS, jqlFilter: `project in (${projects})` }],
    });
    const result = r?.webhookRegistrationResult?.[0];
    if (!result?.createdWebhookId) throw new ToolError("refused", `Jira would not register the webhook: ${result?.errors?.join("; ") || "it returned no id"}`);
    const id = String(result.createdWebhookId);
    return Object.fromEntries(containers.map((c) => [c.externalId, [id]]));
  }

  /** Deletes the webhooks the containers name; ones already gone are ignored by Jira. */
  async removeWebhooks(containers: ContainerRef[]): Promise<void> {
    const ids = webhookIdsOf(containers);
    if (this.tokens.kind !== "oauth" || !ids.length) return;
    await this.api("DELETE", "/webhook", { webhookIds: ids }, { missingIsNull: true });
  }

  /** Jira's webhooks expire 30 days after they were made or last refreshed; each refresh adds 30 days. */
  async refreshWebhooks(containers: ContainerRef[]): Promise<void> {
    const ids = webhookIdsOf(containers);
    if (this.tokens.kind !== "oauth" || !ids.length) return;
    await this.api("PUT", "/webhook/refresh", { webhookIds: ids });
  }

  budget(): Budget {
    return (this.cloudId && budgets.get(this.cloudId)) || { remaining: null, limit: null };
  }
}

const webhookIdsOf = (containers: ContainerRef[]) => [...new Set(containers.flatMap((c) => c.webhookIds ?? []))].map(Number).filter((n) => Number.isInteger(n) && n > 0);

/** Tests: forget cached tokens and budgets. */
export function resetJiraState(): void {
  tokens.clear();
  budgets.clear();
}
