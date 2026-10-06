// Values safe to import from browser code: no database driver behind them.
export const TASK_STATUSES = ["planned", "in_progress", "tested", "completed", "deployed"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export type Harness = "claude_code" | "codex" | "opencode" | "other";
