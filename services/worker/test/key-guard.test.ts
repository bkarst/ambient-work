// The one place where connecting a tool changes segmentation, and the only one allowed to
// (spec/pms-integration.md § Today's key matching breaks this rule): a key in a connected Jira
// project's namespace names a work item there, never an Ambiently task.
import { task, taskLink } from "@ambiently/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { jiraKeyCollision } from "../src/replay/scenarios";
import { bash, ClaudeCodeSim, edit } from "../src/replay/sim";
import { connectTool, replay, stubModel, taskByKey, useDatabase } from "./db";

const db = useDatabase();
const PAYMENTS = "/Users/dana/src/payments-api";

describe("a Jira key in the branch", () => {
  it("links to the Ambiently task with that key while no Jira project claims the prefix", async () => {
    await replay(db, jiraKeyCollision());
    // The branch linked the session to the planned card, whose passing test run then moved it on.
    const planned = await taskByKey(db, "PAY-1");
    expect(planned.status).toBe("tested");
    expect(await db.select().from(task).where(eq(task.origin, "auto"))).toHaveLength(0);
  });

  it("opens a new task and leaves the Ambiently task alone once Jira's PAY project is connected", async () => {
    await connectTool(db, "jira", { externalId: "10001", key: "PAY", name: "Payments" });
    await replay(db, jiraKeyCollision());
    const planned = await taskByKey(db, "PAY-1");
    expect(planned).toMatchObject({ status: "planned", title: "Add rate limiting to upload API" });
    expect(await db.select().from(taskLink).where(eq(taskLink.taskId, planned.id))).toHaveLength(0);
    const [opened] = await db.select().from(task).where(eq(task.origin, "auto"));
    expect(opened).toMatchObject({ status: "tested", repo: "payments-api", branches: ["pay-1-fix-receipt-rounding"] });
    expect(opened.key).not.toBe("PAY-1");
  });

  it("still honors keys of projects Jira does not claim", async () => {
    await connectTool(db, "jira", { externalId: "10002", key: "WEB", name: "Web" });
    await replay(db, jiraKeyCollision());
    expect((await taskByKey(db, "PAY-1")).status).toBe("tested");
  });

  it("applies to the x-task-id header and the prompt too", async () => {
    await connectTool(db, "jira", { externalId: "10001", key: "PAY", name: "Payments" });
    const s = new ClaudeCodeSim({ sessionId: "aaaa0000-0000-4000-8000-000000000011", litellmUserId: "user-lee", litellmTeamId: "team-payments", cwd: PAYMENTS, headers: { "x-task-id": "PAY-1" } });
    s.prompt("PAY-1 again: the limiter still lets bursts through. Tighten the window.").agent("", [edit("src/api/limiter.py")]).agent("Done.");
    await replay(db, s.records);
    expect((await taskByKey(db, "PAY-1")).status).toBe("planned");
    expect(await db.select().from(task).where(eq(task.origin, "auto"))).toHaveLength(1);
  });
});

describe("the same-task question", () => {
  /** Two prompts; the second mentions `key` while doing something else. */
  function mentions(key: string) {
    const s = new ClaudeCodeSim({ sessionId: "aaaa0000-0000-4000-8000-000000000012", litellmUserId: "user-dana", litellmTeamId: "team-payments", cwd: PAYMENTS, branch: "retry-uploads" });
    s.prompt("Uploads that time out are never retried. Add a retry with backoff to the upload client.")
      .agent("", [edit("src/uploads/client.py"), bash("pytest tests/uploads -q", "9 passed in 0.9s")])
      .agent("Added the retry.")
      .wait(60)
      .prompt(`Do it the way we did ${key}, where the backoff caps at a minute and logs each attempt.`)
      .agent("", [edit("src/uploads/client.py")])
      .agent("Capped and logged.");
    return s.records;
  }

  it("is asked when the key names no Ambiently task", async () => {
    const model = stubModel();
    await replay(db, mentions("PAY-7"), new Date(), { model: model.cfg });
    expect(model.calls.map((c) => c.purpose)).toEqual(["segmenter"]);
  });

  it("is not asked when the key names an Ambiently task, which the prompt then links to", async () => {
    const model = stubModel();
    await replay(db, mentions("PAY-1"), new Date(), { model: model.cfg });
    expect(model.calls).toHaveLength(0);
    expect((await taskByKey(db, "PAY-1")).status).toBe("in_progress");
  });

  it("is asked when the key is a connected Jira project's, whatever Ambiently task shares it", async () => {
    await connectTool(db, "jira", { externalId: "10001", key: "PAY", name: "Payments" });
    const model = stubModel();
    await replay(db, mentions("PAY-1"), new Date(), { model: model.cfg });
    expect(model.calls.map((c) => c.purpose)).toEqual(["segmenter"]);
    expect((await taskByKey(db, "PAY-1")).status).toBe("planned");
    // The stub said "continue", so the second prompt stayed on the first task.
    expect(await db.select().from(task).where(eq(task.origin, "auto"))).toHaveLength(1);
  });
});
