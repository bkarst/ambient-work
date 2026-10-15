// Reading references out of text, and checking and normalizing deliveries: the unit layer of
// spec/pms-integration.md § Testing strategy.
import { describe, expect, it } from "vitest";
import { checkDelivery, DeliveryRefused, signDelivery } from "../src/integrations/deliveries";
import { closingReferencesIn, commitMessageIn, githubIssuesIn, jiraKeysIn, mondayIdsIn, pullRequestTextIn } from "../src/integrations/references";

const PROJECTS = new Set(["PAY", "OPS"]);

describe("references", () => {
  it("reads Jira keys of connected projects only, from lowercase branches too", () => {
    expect(jiraKeysIn("pay-142-retry-uploads", PROJECTS).map((r) => r.reference)).toEqual(["PAY-142"]);
    expect(jiraKeysIn("Do it the way we did PAY-7 and OPS-3, not WEB-9", PROJECTS).map((r) => r.reference)).toEqual(["PAY-7", "OPS-3"]);
    expect(jiraKeysIn("pay-1-fix-receipt-rounding", new Set())).toEqual([]);
    // Keys with digits and underscores in the project part; a date is not a key.
    expect(jiraKeysIn("feature/ab2-77_x and 2026-10-14", new Set(["AB2"])).map((r) => r.reference)).toEqual(["AB2-77"]);
  });

  it("reads monday.com item ids among other numbers", () => {
    const text = "Order history pagination (4471235001) closes PR #481, sha 3f9c2ab, at 1760400000000 on port 4100";
    expect(mondayIdsIn(text).map((r) => r.reference)).toEqual(["4471235001", "1760400000000"]);
    expect(mondayIdsIn("v1.2.3 and 12345678.9")).toEqual([]);
  });

  it("reads GitHub issue mentions and closing references", () => {
    expect(githubIssuesIn("Fixes #12, see acme/storefront#7 and the color #fff").map((r) => [r.reference, r.scope])).toEqual([["#12", null], ["acme/storefront#7", "acme/storefront"]]);
    expect(closingReferencesIn("This resolves #12 and fixes: acme/api#3 but mentions #9").map((r) => r.reference)).toEqual(["#12", "acme/api#3"]);
  });

  it("reads what gh pr create and git commit were given", () => {
    expect(pullRequestTextIn('gh pr create --title "Order history pagination (4471235001)" --body "Fixes #12"')).toEqual({ title: "Order history pagination (4471235001)", body: "Fixes #12" });
    expect(pullRequestTextIn("gh pr create --fill")).toEqual({ title: null, body: null });
    expect(commitMessageIn('git add -A && git commit -m "PAY-142: retry uploads"')).toBe("PAY-142: retry uploads");
    expect(commitMessageIn("git commit -am 'quick fix'")).toBe("quick fix");
  });
});

describe("deliveries", () => {
  const jiraBody = JSON.stringify({
    timestamp: 1760400000000, webhookEvent: "jira:issue_updated", user: { accountId: "5b10a2844c20165700ede21g" },
    issue: { id: "10142", key: "PAY-142", self: "https://acme.atlassian.net/rest/api/3/issue/10142", fields: { summary: "Retry uploads that time out", updated: "2026-10-14T10:00:00.000+0000", status: { name: "In Progress", statusCategory: { key: "indeterminate" } }, assignee: { displayName: "Dana Okafor" }, project: { id: "10001", key: "PAY" } } },
    changelog: { items: [{ field: "status" }] },
  });

  it("accepts a Jira delivery signed with the current or the previous secret, and refuses any other", () => {
    const headers = { ...signDelivery("jira", "old-secret", jiraBody), "x-atlassian-webhook-identifier": "d-1" };
    const d = { headers, url: new URL("http://dash/api/v1/integrations/c1"), rawBody: jiraBody };
    const checked = checkDelivery("jira", d, ["new-secret", "old-secret"]);
    expect(checked.deliveryId).toBe("d-1");
    expect(checked.events).toEqual([
      expect.objectContaining({
        kind: "work_item_changed", containerExternalId: "10001", actor: "5b10a2844c20165700ede21g", changedFields: ["status"],
        item: expect.objectContaining({ externalId: "10142", reference: "PAY-142", url: "https://acme.atlassian.net/browse/PAY-142", title: "Retry uploads that time out", statusCategory: "in_progress", statusLabel: "In Progress", assignees: ["Dana Okafor"] }),
      }),
    ]);
    expect(() => checkDelivery("jira", d, ["new-secret"])).toThrow(DeliveryRefused);
    expect(() => checkDelivery("jira", { ...d, headers: {} }, ["old-secret"])).toThrow(DeliveryRefused);
    // A body changed after signing.
    expect(() => checkDelivery("jira", { ...d, rawBody: jiraBody.replace("PAY-142", "PAY-143") }, ["old-secret"])).toThrow(DeliveryRefused);
  });

  it("maps a deleted issue, and leaves events it does not handle as noops", () => {
    const body = JSON.stringify({ webhookEvent: "jira:issue_deleted", issue: { id: "10142", key: "PAY-142", fields: { project: { id: "10001" } } } });
    const events = checkDelivery("jira", { headers: signDelivery("jira", "s", body), url: new URL("http://dash/x"), rawBody: body }, ["s"]).events;
    expect(events).toEqual([{ kind: "work_item_deleted", containerExternalId: "10001", externalId: "10142", actor: null }]);
    const other = JSON.stringify({ webhookEvent: "comment_created", issue: { id: "1", key: "A-1", fields: { project: { id: "9" } } } });
    expect(checkDelivery("jira", { headers: signDelivery("jira", "s", other), url: new URL("http://dash/x"), rawBody: other }, ["s"]).events[0].kind).toBe("noop");
  });

  it("checks monday.com's URL secret, echoes its challenge, and normalizes a status change", () => {
    const url = new URL("http://dash/api/v1/integrations/c2?secret=abc");
    const challenge = JSON.stringify({ challenge: "xyz" });
    expect(checkDelivery("monday", { headers: {}, url, rawBody: challenge }, ["abc"])).toMatchObject({ challenge: "xyz", events: [] });
    expect(() => checkDelivery("monday", { headers: {}, url: new URL("http://dash/x?secret=nope"), rawBody: challenge }, ["abc"])).toThrow(DeliveryRefused);
    const body = JSON.stringify({ event: { type: "update_column_value", boardId: 4471235, pulseId: 4471235001, pulseName: "Order history pagination", columnId: "status", userId: 77, triggerTime: "2026-10-14T10:00:00.000Z", value: { label: { text: "Done", is_done: true } } } });
    const checked = checkDelivery("monday", { headers: {}, url, rawBody: body }, ["abc"]);
    // Without a triggerUuid the id is composed; real deliveries carry one (contract.test.ts).
    expect(checked.deliveryId).toBe("monday:4471235:4471235001:update_column_value:status:2026-10-14T10:00:00.000Z");
    expect(checked.events[0]).toMatchObject({ kind: "work_item_changed", containerExternalId: "4471235", actor: "77", changedFields: ["status"], present: ["title", "status"], item: { externalId: "4471235001", reference: "4471235001", statusCategory: "done", statusLabel: "Done", title: "Order history pagination" } });
    const withUuid = JSON.stringify({ event: { type: "delete_pulse", boardId: 4471235, itemId: 4471235001, itemName: "Order history", userId: 77, triggerUuid: "f16231e4" } });
    expect(checkDelivery("monday", { headers: {}, url, rawBody: withUuid }, ["abc"])).toMatchObject({ deliveryId: "monday:f16231e4", events: [{ kind: "work_item_deleted", externalId: "4471235001", actor: "77" }] });
  });

  it("checks GitHub's signature and delivery id, and normalizes an issue", () => {
    const body = JSON.stringify({ action: "closed", repository: { full_name: "acme/payments-api" }, sender: { id: 501 }, issue: { number: 12, title: "Login test is flaky on CI", state: "closed", state_reason: "completed", html_url: "https://github.com/acme/payments-api/issues/12", assignees: [{ login: "dana" }], updated_at: "2026-10-14T10:00:00Z" } });
    const headers = { ...signDelivery("github", "gh-secret", body), "x-github-event": "issues", "x-github-delivery": "72d3162e" };
    const checked = checkDelivery("github", { headers, url: new URL("http://dash/x"), rawBody: body }, ["gh-secret"]);
    expect(checked.deliveryId).toBe("72d3162e");
    expect(checked.events[0]).toMatchObject({ kind: "work_item_changed", containerExternalId: "acme/payments-api", actor: "501", item: { externalId: "12", reference: "#12", statusCategory: "done", statusLabel: "completed", assignees: ["dana"] } });
    expect(() => checkDelivery("github", { headers: { ...headers, "x-hub-signature-256": "sha256=00" }, url: new URL("http://dash/x"), rawBody: body }, ["gh-secret"])).toThrow(DeliveryRefused);
  });
});
