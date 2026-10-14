import { DEFAULT_AUTO_STATUS_RULES, type SignalKind } from "@ambiently/db";
import { describe, expect, it } from "vitest";
import { autoMoveAllowed, deriveStatus, type StatusSignal } from "../src/status";

let seq = 0;
const sig = (kind: SignalKind, o: Partial<StatusSignal> = {}): StatusSignal => ({
  id: `${kind}-${++seq}`, seq, kind, outcome: "success", partial: false, details: {}, ...o,
});
const rules = DEFAULT_AUTO_STATUS_RULES;
const status = (signals: StatusSignal[], r = rules) => deriveStatus(signals, r);

describe("deriveStatus", () => {
  it("is In progress with no evidence", () => {
    expect(status([]).status).toBe("in_progress");
    expect(status([sig("edit")]).status).toBe("in_progress");
  });

  it("reaches Tested on a full passing run after the last edit, and cites it", () => {
    const edited = sig("edit");
    const test = sig("test_run");
    const out = status([edited, test]);
    expect(out).toMatchObject({ status: "tested", evidence: [test.id] });
  });

  it("falls back to In progress when a new edit invalidates the test run", () => {
    expect(status([sig("edit"), sig("test_run"), sig("edit")]).status).toBe("in_progress");
  });

  it("does not count a failing run, and a later failure cancels an earlier pass", () => {
    expect(status([sig("edit"), sig("test_run", { outcome: "failure" })]).status).toBe("in_progress");
    expect(status([sig("edit"), sig("test_run"), sig("test_run", { outcome: "failure" })]).status).toBe("in_progress");
  });

  it("holds partial runs back unless the team allows them, and badges the card", () => {
    const signals = [sig("edit"), sig("test_run", { partial: true })];
    expect(status(signals)).toMatchObject({ status: "in_progress", flags: { partialTests: true } });
    expect(status(signals, { ...rules, partialTestsReachTested: true }).status).toBe("tested");
  });

  it("reaches Completed when committed, pushed and a PR is opened", () => {
    const base = [sig("edit"), sig("test_run"), sig("commit")];
    expect(status(base).status).toBe("tested");
    expect(status([...base, sig("push")]).status).toBe("tested");
    const out = status([...base, sig("push"), sig("pr_opened")]);
    expect(out.status).toBe("completed");
    expect(out.flags.untested).toBeUndefined();
    expect(out.evidence).toHaveLength(3);
  });

  it("treats gh pr create as the push when no separate push was seen", () => {
    expect(status([sig("edit"), sig("commit"), sig("pr_opened")]).status).toBe("completed");
  });

  it("waits for the merge when the team rule says so", () => {
    const merged = { ...rules, completedOn: "pr_merged" as const };
    const signals = [sig("edit"), sig("commit"), sig("push"), sig("pr_opened")];
    expect(status(signals, merged).status).toBe("in_progress");
    expect(status([...signals, sig("pr_merged")], merged).status).toBe("completed");
  });

  it("counts a push to the default branch for repos without PRs", () => {
    expect(status([sig("edit"), sig("commit"), sig("push", { details: { branch: "main" } })]).status).toBe("completed");
    expect(status([sig("edit"), sig("commit"), sig("push", { details: { branch: "feature" } })]).status).toBe("in_progress");
  });

  it("jumps ahead with an untested badge when work is committed without a test run", () => {
    expect(status([sig("edit"), sig("commit"), sig("push"), sig("pr_opened")])).toMatchObject({
      status: "completed", flags: { untested: true },
    });
  });

  it("goes back to In progress when edits follow the commit", () => {
    expect(status([sig("edit"), sig("commit"), sig("push"), sig("pr_opened"), sig("edit")]).status).toBe("in_progress");
  });

  it("returns to Completed once review fixes are tested, committed and pushed to the open PR", () => {
    const signals = [sig("edit"), sig("commit"), sig("push"), sig("pr_opened"), sig("edit"), sig("test_run"), sig("commit")];
    expect(status(signals).status).toBe("tested");
    expect(status([...signals, sig("push")]).status).toBe("completed");
  });

  it("is Deployed on a successful deploy, whatever came before", () => {
    const deploy = sig("deploy");
    expect(status([sig("edit"), deploy, sig("edit")])).toMatchObject({ status: "deployed", evidence: [deploy.id] });
  });
});

describe("autoMoveAllowed", () => {
  it("allows forward moves and the two loops back", () => {
    expect(autoMoveAllowed("in_progress", "tested")).toBe(true);
    expect(autoMoveAllowed("in_progress", "completed")).toBe(true);
    expect(autoMoveAllowed("tested", "in_progress")).toBe(true);
    expect(autoMoveAllowed("completed", "in_progress")).toBe(true);
  });
  it("never moves a deployed task, or steps Completed back to Tested", () => {
    expect(autoMoveAllowed("deployed", "in_progress")).toBe(false);
    expect(autoMoveAllowed("completed", "tested")).toBe(false);
    expect(autoMoveAllowed("tested", "tested")).toBe(false);
  });
});
