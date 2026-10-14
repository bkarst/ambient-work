import type { Harness, TaskStatus } from "@ambiently/db";
import { HARNESS_LABEL, initials } from "@/lib/format";

const DOT: Record<TaskStatus, string> = {
  planned: "bg-st-planned",
  in_progress: "bg-st-in_progress",
  tested: "bg-st-tested",
  completed: "bg-st-completed",
  deployed: "bg-st-deployed",
};

export function StatusDot({ status }: { status: TaskStatus }) {
  return <span aria-hidden className={`inline-block size-2 shrink-0 rounded-full ${DOT[status]}`} />;
}

export function Avatar({ name }: { name: string | null }) {
  return (
    <span
      title={name ?? "CI"}
      className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-line text-[0.625rem] font-medium text-muted"
    >
      {initials(name)}
    </span>
  );
}

const MONOGRAM: Record<Harness, string> = { claude_code: "CC", codex: "CX", opencode: "OC", cursor: "CU", other: "··" };

export function HarnessBadge({ harness }: { harness: Harness }) {
  return (
    <span
      title={HARNESS_LABEL[harness]}
      aria-label={HARNESS_LABEL[harness]}
      className="inline-flex h-4 items-center rounded border border-line px-1 font-mono text-[0.625rem] leading-none text-muted"
    >
      {MONOGRAM[harness]}
    </span>
  );
}

export function Chip({ children, tone = "neutral" }: { children: React.ReactNode; tone?: "neutral" | "attn" }) {
  const cls = tone === "attn" ? "bg-attn-bg text-attn" : "bg-raised text-muted border border-line";
  return <span className={`inline-flex h-5 items-center rounded px-1.5 text-meta ${cls}`}>{children}</span>;
}

export function LockIcon() {
  return (
    <svg aria-hidden viewBox="0 0 16 16" className="size-3" fill="none" stroke="currentColor" strokeWidth="1.5">
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.5" />
      <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
    </svg>
  );
}

/** "Auto" with a confidence dot, or a lock when a person set the value. */
export function SourceMark({ locked }: { locked: boolean }) {
  return locked ? (
    <span title="Set manually; automatic moves are off" className="inline-flex items-center gap-1 text-meta text-muted">
      <LockIcon /> Manual
    </span>
  ) : (
    <span title="Set automatically from evidence" className="inline-flex items-center gap-1 text-meta text-faint">
      <span aria-hidden className="size-1.5 rounded-full bg-faint" /> Auto
    </span>
  );
}
