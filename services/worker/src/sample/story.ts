// The vocabulary the sample data is written in (stories/). A story is one card: who worked on it,
// what they typed, what the agent did, and what people changed by hand. Nothing here says where the
// card ends up: play.ts turns the sessions into the records a real harness would send, and the
// engine works out the status, the evidence and the cost, as it does for real traffic.
import type { TaskStatus } from "@ambiently/db";

export type Person = "dana" | "lee" | "sam" | "priya" | "mateo" | "ingrid" | "noah" | "grace";
export type Repo = "payments-api" | "storefront" | "mobile-app" | "infra" | "notifications" | "data-exports";
export type TeamPrefix = "PAY" | "WEB" | "MOB" | "PLT";

/** `remote` is Claude Code under Remote Control and `cursor` is Cursor: both are captured through hooks, never the router. */
export type Agent = "claude" | "codex" | "opencode" | "remote" | "cursor";

/** When something happened, counted back from the moment the sample is loaded: working days ago at a local time, or minutes ago. */
export type When = { day: number; time: string } | { minutesAgo: number };
export const day = (n: number, time: string): When => ({ day: n, time });
export const ago = (minutes: number): When => ({ minutesAgo: minutes });

export type Act =
  | { act: "read"; file: string }
  | { act: "edit"; file: string }
  | { act: "run"; command: string; output: string; failed: boolean }
  | { act: "branch"; name: string }
  | { act: "commit"; message: string; files: number }
  | { act: "push" }
  | { act: "pr"; number: number; title: string }
  | { act: "merge"; number: number; title: string };

export const read = (file: string): Act => ({ act: "read", file });
export const edit = (file: string): Act => ({ act: "edit", file });
export const run = (command: string, output: string): Act => ({ act: "run", command, output, failed: false });
/** A command that exits non-zero. */
export const fails = (command: string, output: string): Act => ({ act: "run", command, output, failed: true });
export const branch = (name: string): Act => ({ act: "branch", name });
export const commit = (message: string, files = 2): Act => ({ act: "commit", message, files });
export const push = (): Act => ({ act: "push" });
export const pr = (number: number, title: string): Act => ({ act: "pr", number, title });
export const merge = (number: number, title: string): Act => ({ act: "merge", number, title });

/** One model call: what the agent said, and the tools it used. */
export interface Step {
  say: string;
  acts: Act[];
}
export const step = (say: string, ...acts: Act[]): Step => ({ say, acts });

export interface SummaryText {
  title: string;
  description: string;
  keywords: string[];
}

/** What a person did on the card, `after` minutes past the turn it is written under. */
export type Action = { by: Person; after?: number } & (
  | { do: "move"; to: TaskStatus }
  | { do: "edit"; title?: string; description?: string }
  | { do: "tick"; criterion: number }
  | { do: "make_private" }
);

export interface Turn {
  prompt: string;
  steps: Step[];
  reply: string;
  /** Minutes the person took before typing it, after the last turn ended. */
  after?: number;
  /** Extra calls in which the agent only reads around the repository: what makes a long task long. */
  digging?: number;
  subagent?: { ask: string; finds: Act[]; report: string };
  /** Names the card this turn opens, where it is a new one: work after a deploy is a follow-up, not the same task. */
  opens?: string;
  /** What the summarizer made of the task once this turn ended. Without one, the card keeps its previous text. */
  summary?: SummaryText;
  then?: Action[];
}

export interface Session {
  by: Person;
  agent: Agent;
  repo: Repo;
  /** The branch checked out when the session started. */
  branch?: string;
  at: When;
  turns: Turn[];
}

export interface Plan {
  by: Person;
  at: When;
  team: TeamPrefix;
  title: string;
  description?: string;
  owner?: Person;
  priority?: "P0" | "P1" | "P2" | "P3";
  /** Days from the moment the sample is loaded; negative is overdue. */
  due?: number;
  repo?: Repo;
  criteria?: string[];
  /** A card moved by hand with no agent work on it. */
  moved?: { by: Person; to: TaskStatus; at: When };
}

export interface Story {
  /** Names the story, so a prompt elsewhere can say `{key:id}` and a work item can be linked to it. */
  id: string;
  plan?: Plan;
  sessions?: Session[];
}
