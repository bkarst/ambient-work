// The contract layer (spec/pms-integration.md § Testing strategy): Ambiently's handling of the
// tools held to responses and deliveries captured from real accounts on Oct 15, 2026
// (test/capture/, fixtures under test/fixtures/). The fixtures are redacted, so signatures are
// re-made with a test secret here; the capture itself checked the real ones (each delivery's
// `check.valid`).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkDelivery, jiraEvents, mondayEvents, signDelivery } from "../src/integrations/deliveries";
import { FIXTURES } from "./capture/common";

const load = <T>(name: string): T => JSON.parse(readFileSync(join(FIXTURES, name), "utf8")) as T;
type Step = { name: string; status: number; headers: Record<string, string>; body: unknown };
type Capture = { steps: Step[] };
type Deliveries = { deliveries: { headers: Record<string, string>; query: Record<string, string>; body: Record<string, unknown>; check: { valid: boolean } }[] };
const step = (c: Capture, name: string) => {
  const s = c.steps.find((x) => x.name === name);
  if (!s) throw new Error(`no step ${name}`);
  return s;
};

describe("Jira, as captured", () => {
  const api = load<Capture>("jira-v3-kan-captured-2026-10-15.json");
  const hooks = load<Deliveries>("jira-webhooks-captured-2026-10-15.json");

  it("delivered six signed events, every one of which passed Ambiently's check with the real secret", () => {
    expect(hooks.deliveries).toHaveLength(6);
    expect(hooks.deliveries.every((d) => d.check.valid)).toBe(true);
    for (const d of hooks.deliveries) {
      expect(d.headers["x-hub-signature"]).toMatch(/^<x-hub-signature present: sha256=/);
      expect(d.headers["x-atlassian-webhook-identifier"]).toBeTruthy();
    }
  });

  it("normalizes each delivery, telling the service account's changes from a person's", () => {
    const events = hooks.deliveries.map((d) => jiraEvents(d.body)[0]);
    expect(events.map((e) => e.kind)).toEqual(["work_item_changed", "work_item_changed", "work_item_changed", "work_item_changed", "work_item_changed", "work_item_deleted"]);
    const actors = events.map((e) => ("actor" in e ? e.actor : null));
    // Created, renamed and moved by the integration; renamed and finished by a person; deleted by the integration.
    expect(new Set([actors[0], actors[1], actors[2], actors[5]]).size).toBe(1);
    expect(actors[3]).toBe(actors[4]);
    expect(actors[3]).not.toBe(actors[0]);
    const changed = events.filter((e) => e.kind === "work_item_changed");
    expect(changed.map((e) => e.item.statusCategory)).toEqual(["todo", "todo", "in_progress", "in_progress", "done"]);
    expect(changed[3]).toMatchObject({ changedFields: ["summary"], item: { title: "Ambiently webhook capture (renamed by a person)" } });
    expect(changed.every((e) => e.present === undefined)).toBe(true);
  });

  it("still verifies a redacted delivery re-signed with a test secret, and refuses it under another", () => {
    const d = hooks.deliveries[3];
    const rawBody = JSON.stringify(d.body);
    const headers = { ...signDelivery("jira", "test-secret", rawBody), "x-atlassian-webhook-identifier": d.headers["x-atlassian-webhook-identifier"] };
    expect(checkDelivery("jira", { headers, url: new URL("https://dash/x"), rawBody }, ["test-secret"]).events[0].kind).toBe("work_item_changed");
    expect(() => checkDelivery("jira", { headers, url: new URL("https://dash/x"), rawBody }, ["other"])).toThrow();
  });

  it("answers the API calls the adapter will make in the shapes it expects", () => {
    expect(step(api, "myself").body).toMatchObject({ accountType: "app" });
    // Transitions carry their target's status category; picking by category is what the adapter does.
    const transitions = (step(api, "transitions").body as { transitions: { to: { statusCategory: { key: string } } }[] }).transitions;
    expect(new Set(transitions.map((t) => t.to.statusCategory.key))).toEqual(new Set(["new", "indeterminate", "done"]));
    // A remote link read by globalId is one object, updated in place.
    expect(step(api, "remote link after update").body).toMatchObject({ object: { summary: "2 agent tasks · 40K tokens · $0.11 estimated" } });
    expect(step(api, "remote link delete").status).toBe(204);
    // Labels follow the credential's locale unless the request asks for a language.
    const names = (s: Step) => (s.body as { statuses: { name: string }[] }[]).flatMap((t) => t.statuses.map((x) => x.name));
    expect(names(step(api, "project statuses, forced English"))).toEqual(expect.arrayContaining(["To Do", "In Progress", "Done"]));
    expect(names(step(api, "project statuses, account locale"))).not.toContain("To Do");
    // A service account cannot use dynamic webhooks.
    expect(step(api, "register dynamic webhook").status).toBe(500);
    expect(step(api, "read issue").body).toMatchObject({ fields: { status: { statusCategory: { key: "new" } }, labels: ["ambiently-capture"] } });
  });
});

describe("monday.com, as captured", () => {
  const api = load<Capture>("monday-2026-10-captured-2026-10-15.json");
  const hooks = load<Deliveries>("monday-webhooks-captured-2026-10-15.json");
  const events = hooks.deliveries.slice(1).map((d) => mondayEvents(d.body.event as Record<string, unknown>)[0]);

  it("challenged once, then delivered six events, all accepted on the URL's secret", () => {
    expect(hooks.deliveries[0].body).toHaveProperty("challenge");
    expect(hooks.deliveries).toHaveLength(7);
    expect(hooks.deliveries.every((d) => d.check.valid && d.query.secret === "url-secret")).toBe(true);
    // Unsigned: a webhook made with a personal token carries no Authorization header.
    expect(hooks.deliveries.some((d) => "authorization" in d.headers)).toBe(false);
    expect(hooks.deliveries.slice(1).every((d) => typeof (d.body.event as { triggerUuid?: string }).triggerUuid === "string")).toBe(true);
  });

  it("normalizes create, rename, status and delete, and says which fields each carried", () => {
    expect(events.map((e) => e.kind)).toEqual(["work_item_changed", "work_item_changed", "work_item_changed", "work_item_changed", "work_item_changed", "work_item_deleted"]);
    const [created, renamed, statusByIntegration, statusByPerson, renamedByPerson, deleted] = events;
    expect(created).toMatchObject({ changedFields: ["created"], present: ["title"], item: { title: "Ambiently webhook capture" } });
    expect(renamed).toMatchObject({ changedFields: ["title"], present: ["title"], item: { title: "Ambiently webhook capture (renamed by the integration)" } });
    expect(statusByIntegration).toMatchObject({ present: ["title", "status"], item: { statusCategory: "open", statusLabel: "Working on it" } });
    expect(statusByPerson).toMatchObject({ present: ["title", "status"], item: { statusCategory: "done", statusLabel: "Done" } });
    // A rename carries no status: it must not be read as "open".
    expect(renamedByPerson).toMatchObject({ present: ["title"], item: { title: "Ambiently webhook capture (renamed by a person)" } });
    expect(deleted).toMatchObject({ kind: "work_item_deleted", containerExternalId: expect.any(String) });
    expect(deleted.kind === "work_item_deleted" && deleted.externalId).toBe(created.kind === "work_item_changed" && created.item.externalId);
  });

  it("names the same user for the integration's changes and the person's when the token is a person's", () => {
    // Why the org credential must be a service user or a dedicated member: with a personal token,
    // nothing tells Ambiently's own writes from the person's, and push mode's locks cannot work.
    const actors = new Set(events.map((e) => ("actor" in e ? e.actor : null)));
    expect(actors.size).toBe(1);
  });

  it("answers the API calls the adapter will make in the shapes it expects", () => {
    const labels = (step(api, "status labels").body as { data: { boards: { columns: { settings_str: string }[] }[] } }).data.boards[0].columns[0].settings_str;
    // Done-ness lives in done_colors (label indexes), not on each label.
    expect(JSON.parse(labels)).toMatchObject({ labels: expect.objectContaining({ "1": "Done" }), done_colors: [1] });
    const link = (step(api, "read link column").body as { data: { items: { column_values: { type: string; value: string }[] }[] } }).data.items[0].column_values[0];
    expect(link.type).toBe("link");
    expect(JSON.parse(link.value)).toMatchObject({ url: "https://ambiently.example/work-items/capture", text: "1 agent task · 12K tokens · $0.04 estimated" });
    expect((step(api, "read cleared link column").body as { data: { items: { column_values: { value: unknown }[] }[] } }).data.items[0].column_values[0].value).toBeNull();
    expect((step(api, "set description").body as { errors?: { extensions?: { code?: string } }[] }).errors?.[0]?.extensions?.code).toBe("INTERNAL_SERVER_ERROR");
    expect(step(api, "me").headers["ratelimit-policy"]).toMatch(/minuteRate.*complexityMinute/);
  });
});
