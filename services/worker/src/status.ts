// Status inference (spec § Status model and inference). Status is a pure function of a task's
// signals: it moves forward only on evidence, and falls back to In progress when a later edit
// invalidates that evidence.
import type { AutoStatusRules, SignalKind, TaskFlags, TaskStatus } from "@ambiently/db";

export interface StatusSignal {
  id: string;
  seq: number;
  kind: SignalKind;
  outcome: "success" | "failure";
  partial: boolean;
  details: Record<string, unknown>;
}

export interface DerivedStatus {
  status: Exclude<TaskStatus, "planned">;
  /** Signal ids that justify it, shown on the card as "why this status". */
  evidence: string[];
  flags: TaskFlags;
}

const DEFAULT_BRANCHES = new Set(["main", "master", "trunk", "develop"]);

export function isDefaultBranch(branch: string | null | undefined): boolean {
  return !!branch && DEFAULT_BRANCHES.has(branch);
}

export function deriveStatus(signals: StatusSignal[], rules: AutoStatusRules): DerivedStatus {
  const ordered = [...signals].sort((a, b) => a.seq - b.seq);
  const last = (pred: (s: StatusSignal) => boolean) => ordered.findLast(pred);
  const ok = (kind: SignalKind) => (s: StatusSignal) => s.kind === kind && s.outcome === "success";

  const edit = last(ok("edit"));
  const after = (s: StatusSignal | undefined, ref: StatusSignal | undefined) => !!s && (!ref || s.seq > ref.seq);

  // The latest test run that counts decides Tested: a later failing run cancels an earlier pass.
  const counts = (s: StatusSignal) => s.kind === "test_run" && (!s.partial || rules.partialTestsReachTested);
  const test = last(counts);
  const tested = !!test && test.outcome === "success" && after(test, edit);
  const partialPass = last((s) => s.kind === "test_run" && s.partial && s.outcome === "success");

  const flags: TaskFlags = {};
  if (!tested && after(partialPass, edit)) flags.partialTests = true;

  const deploy = last(ok("deploy"));
  if (deploy) {
    if (!tested) flags.untested = true;
    return { status: "deployed", evidence: [deploy.id], flags };
  }

  // Completed: the work is committed with nothing edited since, it is pushed, and a PR is opened
  // (or merged, by team rule). Repos without PRs count a push to the default branch.
  const commit = last(ok("commit"));
  const committed = !!commit && after(commit, edit);
  if (committed) {
    const push = last(ok("push"));
    const prOpened = last(ok("pr_opened"));
    const prMerged = last(ok("pr_merged"));
    const pushed = after(push, commit) || after(prOpened, commit);
    const pr = rules.completedOn === "pr_merged" ? prMerged : (prOpened ?? prMerged);
    const pushedToDefault = after(push, commit) && isDefaultBranch(push!.details.branch as string | null);
    if ((pushed && pr) || (pushedToDefault && !prOpened)) {
      if (!tested) flags.untested = true;
      const evidence = [commit!.id, push?.id, pr?.id].filter((x): x is string => !!x);
      return { status: "completed", evidence: [...new Set(evidence)], flags };
    }
  }

  if (tested) return { status: "tested", evidence: [test!.id], flags };
  return { status: "in_progress", evidence: edit && test?.outcome === "success" ? [edit.id] : [], flags };
}

const ORDER: TaskStatus[] = ["planned", "in_progress", "tested", "completed", "deployed"];

/**
 * Whether automation may move a task from `current` to `next`. Forward moves always may; the only
 * automatic moves back are Tested or Completed to In progress. Deployed is terminal.
 */
export function autoMoveAllowed(current: TaskStatus, next: TaskStatus): boolean {
  if (current === next || current === "deployed") return false;
  if (ORDER.indexOf(next) > ORDER.indexOf(current)) return true;
  return next === "in_progress" && (current === "tested" || current === "completed");
}
