// Redaction (spec § Privacy, security and retention). The vectors are shared with the callback's
// implementation in router/ambient_work_callback/redact.py.
import { readFileSync } from "node:fs";
import { signal, task, taskEvent, turn } from "@ambient/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { redact, redactDeep } from "../src/redact";
import { bash, ClaudeCodeSim, edit } from "../src/replay/sim";
import { replay, useDatabase } from "./db";

const db = useDatabase();

const { vectors } = JSON.parse(readFileSync(new URL("../../../packages/redaction/vectors.json", import.meta.url), "utf8")) as {
  vectors: { name: string; input: string[]; output: string }[];
};

describe("redaction", () => {
  it.each(vectors)("$name", ({ input, output }) => {
    expect(redact(input.join(""))).toBe(output);
  });

  it("reaches every string and leaves keys and shape alone", () => {
    const planted = `gh${"p_"}A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8`;
    const masked = redactDeep({ command: `gh auth login --with-token ${planted}`, files: ["a.py"], token: null, count: 3 });
    expect(masked).toEqual({ command: "gh auth login --with-token [REDACTED:github-token]", files: ["a.py"], token: null, count: 3 });
  });

  it("stays fast on a large body", () => {
    const blob = `eyJ${"QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo".repeat(40_000)}`.slice(0, 1_500_000);
    const started = performance.now();
    redact(blob);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("redaction in what the worker writes", () => {
  // Built from parts so this file holds nothing a secret scanner would flag.
  const planted = `gh${"p_"}A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8`;

  it("keeps a secret typed into a prompt or a command out of everything the worker writes", async () => {
    const s = new ClaudeCodeSim({ sessionId: "5f0c2a9e-7777-4c0a-9d6e-000000000007", litellmUserId: "user-dana", litellmTeamId: "team-payments", cwd: "/Users/dana/src/payments-api" });
    s.prompt(`Push the fix. My token is ${planted} if you need it.`)
      .agent("", [edit("calc.py"), bash(`git push https://dana:${planted}@github.com/acme/payments-api.git HEAD`, "To github.com:acme/payments-api.git\n * [new branch]      HEAD -> fix")])
      .agent(`Pushed with ${planted}.`);
    // These records go straight to the engine, as a replay does, so the callback never saw them.
    await replay(db, s.records);

    const written = JSON.stringify([await db.select().from(task), await db.select().from(turn), await db.select().from(signal), await db.select().from(taskEvent)]);
    expect(written).not.toContain(planted);
    expect(written).toContain("[REDACTED:github-token]");
    const [t] = await db.select().from(task).where(eq(task.origin, "auto"));
    expect(t.title).toBe("Push the fix. My token is [REDACTED:github-token] if you need it.");
  });
});
