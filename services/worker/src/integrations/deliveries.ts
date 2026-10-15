// Webhook deliveries, checked and normalized (spec/pms-integration.md § Receiving changes and text
// from the tools, step 1). Pure functions over a delivery's headers, URL and body, so the dashboard
// can run them on the request path without an adapter or a credential. The payload shapes below
// follow each tool's documentation and are provisional until stage 1 captures real deliveries
// (spec § Verification strategy); each is marked where it reads a documented field.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { PmsTool, WorkItemStatus } from "@ambiently/db";
import type { NormalizedEvent } from "./adapter";

export interface Delivery {
  headers: Record<string, string | undefined>;
  url: URL;
  rawBody: string;
}

export interface CheckedDelivery {
  /** The tool's id for the delivery, the same on every retry. */
  deliveryId: string;
  events: NormalizedEvent[];
  /** monday.com posts a challenge when a webhook is created; the endpoint answers with it and stores nothing. */
  challenge?: string;
}

export class DeliveryRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeliveryRefused";
  }
}

const hmac = (secret: string, body: string) => createHmac("sha256", secret).update(body).digest("hex");

function sameSignature(given: string | undefined, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Whether a delivery's signature matches one of the secrets (the current one, and during a rotation the previous one). */
function signedWith(delivery: Delivery, header: string, prefix: string, secrets: string[]): boolean {
  const given = delivery.headers[header];
  return secrets.some((s) => sameSignature(given, `${prefix}${hmac(s, delivery.rawBody)}`));
}

function parse(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw) as unknown;
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    throw new DeliveryRefused("body is not JSON");
  }
}

const obj = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/**
 * Checks a delivery against the connection's secrets and turns it into normalized events.
 * @param appSecret the client secret of Ambiently's Jira app, which signs the deliveries of the webhooks the app registered
 * @throws DeliveryRefused when the signature or secret does not match, or the body is not what the tool sends
 */
export function checkDelivery(tool: PmsTool, delivery: Delivery, secrets: string[], appSecret?: string | null, now = new Date()): CheckedDelivery {
  switch (tool) {
    case "jira":
      return jira(delivery, secrets, appSecret ?? null, now);
    case "monday":
      return monday(delivery, secrets);
    case "github":
      return github(delivery, secrets);
  }
}

// The webhook Ambiently's app registers is delivered with a JWT in Authorization, signed with the
// app's client secret ("secured by bearer authentication"). An admin webhook, made by hand where the
// app could not register one, signs with HMAC SHA-256 in X-Hub-Signature as "sha256=<hex>" instead.
// Both carry X-Atlassian-Webhook-Identifier, the same across retries (Jira Cloud webhooks documentation).
function jira(d: Delivery, secrets: string[], appSecret: string | null, now: Date): CheckedDelivery {
  const bearer = /^(?:Bearer|JWT)\s+(\S+)$/i.exec(d.headers.authorization ?? "")?.[1];
  if (bearer) {
    if (!appSecret || !verifyJwt(bearer, appSecret, now)) throw new DeliveryRefused("The webhook's token is not signed by Ambiently's Jira app");
  } else if (!signedWith(d, "x-hub-signature", "sha256=", secrets)) {
    throw new DeliveryRefused("X-Hub-Signature does not match");
  }
  const body = parse(d.rawBody);
  const deliveryId = d.headers["x-atlassian-webhook-identifier"] ?? `jira:${str(body.timestamp) ?? d.rawBody.length}:${str(obj(body.issue).key) ?? ""}`;
  return { deliveryId, events: jiraEvents(body) };
}

/**
 * An HS256 JWT signed with `secret`, unexpired. Jira's documentation names neither the algorithm nor
 * the claims of a delivery's token; HS256 is what a token "signed with the app's client secret" means
 * for a shared secret, and an `exp`, when present, is honored with a minute's leeway.
 */
export function verifyJwt(token: string, secret: string, now = new Date()): boolean {
  const [head, body, signature] = token.split(".");
  if (!head || !body || !signature) return false;
  let header: { alg?: string };
  let claims: { exp?: unknown };
  try {
    header = JSON.parse(Buffer.from(head, "base64url").toString("utf8"));
    claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return false;
  }
  if (header.alg !== "HS256") return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url"));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return false;
  return typeof claims.exp !== "number" || claims.exp * 1000 > now.getTime() - 60_000;
}

/** Jira's status categories: `new`, `indeterminate`, `done` (the statusCategory key on an issue's status field). */
const JIRA_CATEGORY: Record<string, WorkItemStatus> = { new: "todo", indeterminate: "in_progress", done: "done", undefined: "open" };

export function jiraEvents(body: Record<string, unknown>): NormalizedEvent[] {
  const event = str(body.webhookEvent);
  const issue = obj(body.issue);
  const fields = obj(issue.fields);
  const project = obj(fields.project);
  const id = str(issue.id);
  const key = str(issue.key);
  const containerExternalId = str(project.id) ?? str(project.key);
  if (!event || !id || !key || !containerExternalId) return [{ kind: "noop", note: `unhandled Jira event ${event ?? "(none)"}` }];
  const actor = str(obj(body.user).accountId);
  if (event === "jira:issue_deleted") return [{ kind: "work_item_deleted", containerExternalId, externalId: id, actor }];
  if (event !== "jira:issue_created" && event !== "jira:issue_updated") return [{ kind: "noop", note: `unhandled Jira event ${event}` }];
  const status = obj(fields.status);
  const category = str(obj(status.statusCategory).key) ?? "undefined";
  const assignee = str(obj(fields.assignee).displayName);
  const changed = (obj(body.changelog).items as unknown[] | undefined)?.map((i) => str(obj(i).field)).filter((f): f is string => !!f) ?? [];
  const site = str(issue.self)?.replace(/\/rest\/.*$/, "") ?? "";
  return [
    {
      kind: "work_item_changed",
      containerExternalId,
      item: {
        externalId: id, reference: key, url: `${site}/browse/${key}`, title: str(fields.summary) ?? key,
        statusCategory: JIRA_CATEGORY[category] ?? "open", statusLabel: str(status.name), assignees: assignee ? [assignee] : [],
        updatedAt: str(fields.updated) ? new Date(str(fields.updated)!) : null,
      },
      actor,
      changedFields: changed,
    },
  ];
}

// monday.com webhooks made with a personal or service token are unsigned, so the URL carries a
// secret of Ambiently's. On creation monday.com posts {"challenge": …} and expects it echoed back.
function monday(d: Delivery, secrets: string[]): CheckedDelivery {
  const given = d.url.searchParams.get("secret") ?? "";
  if (!secrets.some((s) => sameSignature(given, s))) throw new DeliveryRefused("the URL's secret does not match");
  const body = parse(d.rawBody);
  const challenge = str(body.challenge);
  if (challenge) return { deliveryId: `challenge:${challenge}`, events: [], challenge };
  const event = obj(body.event);
  // Every event carries a triggerUuid (captured Oct 15, 2026); the composed id is the fallback.
  const deliveryId = str(event.triggerUuid)
    ? `monday:${str(event.triggerUuid)}`
    : `monday:${String(event.boardId ?? "")}:${String(event.pulseId ?? event.itemId ?? "")}:${str(event.type) ?? ""}:${str(event.columnId) ?? ""}:${str(event.triggerTime) ?? ""}`;
  return { deliveryId, events: mondayEvents(event) };
}

export function mondayEvents(event: Record<string, unknown>): NormalizedEvent[] {
  // Shapes as captured on Oct 15, 2026 (services/worker/test/fixtures/monday-webhooks-captured-2026-10-15.json):
  // create_pulse and update_column_value name the item in pulseId and pulseName, update_name carries
  // only value.name, and delete_pulse names it in itemId and itemName. A status column reports
  // columnType "color", and its label carries is_done.
  const type = str(event.type);
  const boardId = event.boardId !== undefined ? String(event.boardId) : null;
  const rawItem = event.pulseId ?? event.itemId;
  const itemId = rawItem !== undefined && rawItem !== null ? String(rawItem) : null;
  if (!type || !boardId || !itemId) return [{ kind: "noop", note: `unhandled monday.com event ${type ?? "(none)"}` }];
  const actor = event.userId !== undefined && event.userId !== null ? String(event.userId) : null;
  if (type === "delete_pulse" || type === "item_deleted" || type === "archive_pulse" || type === "item_archived") {
    return [{ kind: "work_item_deleted", containerExternalId: boardId, externalId: itemId, actor }];
  }
  const value = obj(event.value);
  const label = obj(value.label);
  const title = type === "update_name" || type === "change_name" ? (str(value.name) ?? str(event.pulseName)) : (str(event.pulseName) ?? str(event.itemName));
  const status = "is_done" in label ? { category: (label.is_done ? "done" : "open") as WorkItemStatus, label: str(label.text) } : null;
  const peopleValue = value.personsAndTeams as unknown[] | undefined;
  const people = Array.isArray(peopleValue) ? peopleValue.map((p) => str(obj(p).name) ?? String(obj(p).id ?? "")).filter(Boolean) : null;
  const present: ("title" | "status" | "assignees")[] = [...(title ? ["title" as const] : []), ...(status ? ["status" as const] : []), ...(people ? ["assignees" as const] : [])];
  const changedFields = type === "update_name" || type === "change_name" ? ["title"] : type === "create_pulse" || type === "create_item" ? ["created"] : str(event.columnId) ? [str(event.columnId)!] : [];
  return [
    {
      kind: "work_item_changed",
      containerExternalId: boardId,
      item: {
        externalId: itemId, reference: itemId, url: `https://view.monday.com/${boardId}/pulses/${itemId}`,
        title: title ?? itemId,
        statusCategory: status?.category ?? "open", statusLabel: status?.label ?? null, assignees: people ?? [],
        updatedAt: str(event.triggerTime) ? new Date(str(event.triggerTime)!) : null,
      },
      actor,
      changedFields,
      present,
    },
  ];
}

// GitHub signs organization webhooks with HMAC SHA-256 in X-Hub-Signature-256 as "sha256=<hex>"
// and identifies each delivery in X-GitHub-Delivery.
function github(d: Delivery, secrets: string[]): CheckedDelivery {
  if (!signedWith(d, "x-hub-signature-256", "sha256=", secrets)) throw new DeliveryRefused("X-Hub-Signature-256 does not match");
  const body = parse(d.rawBody);
  const deliveryId = d.headers["x-github-delivery"] ?? `github:${d.rawBody.length}`;
  return { deliveryId, events: githubEvents(d.headers["x-github-event"] ?? "", body) };
}

export function githubEvents(event: string, body: Record<string, unknown>): NormalizedEvent[] {
  const repo = str(obj(body.repository).full_name);
  if (event !== "issues" || !repo) return [{ kind: "noop", note: `unhandled GitHub event ${event || "(none)"}` }];
  const issue = obj(body.issue);
  const number = typeof issue.number === "number" ? issue.number : null;
  if (number === null) return [{ kind: "noop", note: "issues event without a number" }];
  const actor = obj(body.sender).id !== undefined ? String(obj(body.sender).id) : null;
  if (body.action === "deleted") return [{ kind: "work_item_deleted", containerExternalId: repo, externalId: String(number), actor }];
  const state = str(issue.state);
  const assignees = (issue.assignees as unknown[] | undefined)?.map((a) => str(obj(a).login)).filter((l): l is string => !!l) ?? [];
  return [
    {
      kind: "work_item_changed",
      containerExternalId: repo,
      item: {
        externalId: String(number), reference: `#${number}`, url: str(issue.html_url) ?? `https://github.com/${repo}/issues/${number}`,
        title: str(issue.title) ?? `#${number}`, statusCategory: state === "closed" ? "done" : "open",
        statusLabel: state === "closed" ? (str(issue.state_reason) ?? "closed") : "open", assignees,
        updatedAt: str(issue.updated_at) ? new Date(str(issue.updated_at)!) : null,
      },
      actor,
      changedFields: [str(body.action) ?? "edited"],
    },
  ];
}

/** The signature header a tool would send for a body: what the fakes and tests use to make deliveries. */
export function signDelivery(tool: PmsTool, secret: string, rawBody: string): Record<string, string> {
  if (tool === "jira") return { "x-hub-signature": `sha256=${hmac(secret, rawBody)}` };
  if (tool === "github") return { "x-hub-signature-256": `sha256=${hmac(secret, rawBody)}` };
  return {};
}
