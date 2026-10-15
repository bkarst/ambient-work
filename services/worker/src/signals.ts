// Signal extraction (spec § Capture pipeline, step 6): turns tool calls and their results into
// evidence the status rules can cite.
import type { SignalKind } from "@ambiently/db";
import { analyzeCommand, outputShowsFailure, outputShowsPass, type CommandRules } from "./commands";
import type { Msg, Part } from "./transcript";

export interface ExtractedSignal {
  kind: SignalKind;
  outcome: "success" | "failure";
  partial: boolean;
  details: Record<string, unknown>;
  toolCallId: string;
}

export interface Extraction {
  signals: ExtractedSignal[];
  /** Something beyond reading happened: an edit or a state-changing command. */
  hasWork: boolean;
  /** Branch created or switched to. */
  branch: string | null;
  /** `owner/name` seen in git or gh output. */
  repo: string | null;
}

type ToolCall = Extract<Part, { type: "tool_call" }>;
type ToolResult = Extract<Part, { type: "tool_result" }>;
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

// Cursor names its tools by kind (`Shell`, `Write`, `Delete`), as its hooks report them.
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", "apply_patch", "str_replace_based_edit_tool", "str_replace_editor", "edit", "write", "Delete"]);
const SHELL_TOOLS = new Set(["Bash", "shell", "shell_command", "exec_command", "exec", "local_shell", "container.exec", "bash", "run_terminal_cmd", "Shell"]);

function unquote(literal: string): string {
  if (literal[0] === '"') {
    try {
      return JSON.parse(literal) as string;
    } catch {
      // JS-only escapes; fall through to the manual path
    }
  }
  return literal
    .slice(1, -1)
    .replace(/\\(n|t|r|\\|"|'|`)/g, (_, c: string) => ({ n: "\n", t: "\t", r: "\r" })[c] ?? c);
}

/**
 * Codex 0.157 calls tools by writing JavaScript, such as
 * `const r = await tools.exec_command({cmd:"pytest -q", yield_time_ms:10000}); text(r.output);`.
 * Returns the shell commands such a script runs.
 */
export function codeModeCommands(script: string): string[] {
  const literal = /["']?\b(?:cmd|command)["']?\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)/g;
  return [...script.matchAll(literal)].map((m) => unquote(m[1]));
}

/** The command line out of whichever shape the harness's shell tool uses. */
export function shellCommand(input: unknown): string | null {
  if (typeof input === "string") {
    if (!/\btools\.\w+\s*\(/.test(input)) return input;
    const commands = codeModeCommands(input);
    return commands.length ? commands.join("\n") : null;
  }
  if (!isObj(input)) return null;
  const raw = input.command ?? input.cmd;
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    const argv = raw.filter((a): a is string => typeof a === "string");
    // ["bash", "-lc", "<script>"] is how Codex wraps a command line.
    if (argv.length >= 3 && /^(ba|z|da)?sh$/.test(argv[0].split("/").pop() ?? "") && /^-\w*c$/.test(argv[1])) return argv[2];
    return argv.join(" ");
  }
  return null;
}

function editedPaths(call: ToolCall): string[] {
  if (isObj(call.input)) {
    const p = call.input.file_path ?? call.input.filePath ?? call.input.path ?? call.input.notebook_path;
    if (typeof p === "string") return [p];
  }
  const wrapped = isObj(call.input) ? (call.input.input ?? call.input.patchText) : null;
  const patch = typeof call.input === "string" ? call.input : typeof wrapped === "string" ? wrapped : "";
  return [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => m[1].trim());
}

function succeeded(result: ToolResult): boolean | null {
  if (result.exitCode !== null) return result.exitCode === 0;
  return result.isError === null ? null : !result.isError;
}

const REPO = /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?(?=[\s/]|$)/;
const PR_URL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)/;
/**
 * A GitHub MCP tool that opens a pull request, as Claude Code (`mcp__github__create_pull_request`)
 * or another harness names it. Only a tool that creates one counts: tools that read pull requests
 * print the same URLs and prove nothing (spec/github-integration.md § What Ambiently already sees).
 */
const PR_CREATE_TOOL = /(?:^|__|\.)create_pull_request$/;
// What git and gh print when the step worked, for results that carry no exit code.
const SWITCHED = /^Switched to (?:a new )?branch /m;
const PUSHED_REF = /^(?!\s*!).*\s->\s+(\S+)/m;
const PUSH_REFUSED = /^\s*! \[|^(?:error|fatal): /m;
const MERGED = /\bmerged\b/i;

/** A pull request's URL and number, from whatever printed them. */
function pullRequestIn(text: string): { url: string; number: number } | null {
  const m = PR_URL.exec(text);
  return m ? { url: m[0], number: Number(m[1]) } : null;
}

/** Whether a command line works somewhere other than the directory it started in. */
export function leavesDirectory(command: string): boolean {
  return /(?:^|&&|;|\|)\s*(?:cd|pushd)\s/.test(command) || /\bgit\s+-C\s/.test(command) || /\(\s*cd\s/.test(command);
}

/**
 * Whether a repository URL in the command's output names the session's own project. Only git's
 * output does: a URL in anything else (a grep over a test file, a page fetched) is just text, and
 * a remote listed from some other checkout (`cd ../x && git remote -v`, `git -C /tmp/y …`) says
 * nothing about this session's project.
 */
export function namesOwnRepository(command: string): boolean {
  return /(?:^|&&|;|\|)\s*(?:git|gh)\s/.test(command) && !leavesDirectory(command);
}

/**
 * @param all every message in the request, to find the tool call a result answers
 * @param fresh the messages not seen in an earlier call of this conversation
 */
export function extractSignals(all: Msg[], fresh: Msg[], rules: CommandRules): Extraction {
  const calls = new Map<string, ToolCall>();
  for (const m of all) for (const p of m.parts) if (p.type === "tool_call") calls.set(p.id, p);

  const out: Extraction = { signals: [], hasWork: false, branch: null, repo: null };
  const add = (toolCallId: string, kind: SignalKind, ok: boolean, details: Obj = {}, partial = false) =>
    out.signals.push({ kind, outcome: ok ? "success" : "failure", partial, details, toolCallId });

  for (const m of fresh) {
    for (const result of m.parts) {
      if (result.type !== "tool_result") continue;
      const call = calls.get(result.id);
      if (!call) continue;
      const ok = succeeded(result);

      if (EDIT_TOOLS.has(call.name)) {
        out.hasWork = true;
        if (ok !== false) add(call.id, "edit", true, { files: editedPaths(call), tool: call.name });
        continue;
      }
      if (PR_CREATE_TOOL.test(call.name)) {
        // The tool's result is the pull request GitHub returned, URL included.
        out.hasWork = true;
        const pr = ok !== false ? pullRequestIn(result.output) : null;
        if (pr) add(call.id, "pr_opened", true, { tool: call.name, ...pr });
        continue;
      }
      if (!SHELL_TOOLS.has(call.name)) continue;
      const command = shellCommand(call.input);
      if (typeof call.input === "string" && /\btools\.apply_patch\b/.test(call.input)) {
        // A patch applied from a code-mode script. When the same script goes on to run a command,
        // a non-zero exit is that command's: the patch came first and went in. Counting an edit
        // that did not happen can only hold a status back, never move it forward.
        out.hasWork = true;
        if (ok !== false || command) add(call.id, "edit", true, { files: editedPaths({ ...call, input: call.input.replace(/\\n/g, "\n") }), tool: "apply_patch" });
      }
      if (!command) continue;

      // Codex applies patches through the shell.
      if (/^\s*apply_patch\b/.test(command) || /<<'?EOF'?\n\*\*\* Begin Patch/.test(command)) {
        out.hasWork = true;
        if (ok !== false) add(call.id, "edit", true, { files: editedPaths({ ...call, input: command }), tool: "apply_patch" });
        continue;
      }

      const facts = analyzeCommand(command, rules);
      if (!facts.readOnly) out.hasWork = true;
      // Files written from the shell are edits too, and come before any test run in the same line.
      if (facts.writes.length && ok !== false) add(call.id, "edit", true, { files: [...new Set(facts.writes)], tool: "shell" });
      if (namesOwnRepository(command)) {
        const repo = REPO.exec(result.output)?.[1];
        if (repo) out.repo = repo;
      }
      const cmd = command.length > 300 ? `${command.slice(0, 300)}…` : command;

      if (facts.test) {
        // A piped run reports the pipe's exit code, so the output has to agree before it counts as a pass.
        // With no exit code at all, a pass needs the output itself to say so.
        const exited = ok === true || (ok === null && outputShowsPass(result.output));
        const passed = exited && !((facts.piped || result.exitCode === null) && outputShowsFailure(result.output));
        const knownFailure = ok === false || outputShowsFailure(result.output);
        if (passed || knownFailure) add(call.id, "test_run", passed, { command: cmd, runner: facts.test.runner }, facts.test.partial);
      }
      if (ok === false) continue;
      // With no exit code (OpenCode never sends one, Codex only sometimes) a step counts only when
      // its own output proves it. A deploy prints nothing that could, so it needs the exit code.
      const exited = ok === true;
      if (facts.branch && (exited || SWITCHED.test(result.output))) out.branch = facts.branch;
      if (facts.commit) {
        const m = /\[([^\]\s]+)[^\]]*? ([0-9a-f]{7,40})\]/.exec(result.output);
        if (m) add(call.id, "commit", true, { command: cmd, sha: m[2], branch: m[1] });
      }
      if (facts.push) {
        const ref = PUSH_REFUSED.test(result.output) ? null : PUSHED_REF.exec(result.output);
        if (exited || ref) add(call.id, "push", true, { command: cmd, branch: ref?.[1] ?? /->\s+(\S+)/.exec(result.output)?.[1] ?? null });
      }
      if (facts.prCreate) {
        const pr = pullRequestIn(result.output);
        if (pr) add(call.id, "pr_opened", true, { command: cmd, ...pr });
      }
      if (facts.prMerge && (exited || MERGED.test(result.output))) {
        // `gh pr merge 481` names the pull request by number and prints no URL; the number is kept
        // so GitHub can find it from the session's repository.
        const pr = pullRequestIn(`${command}\n${result.output}`);
        const numbered = /\bgh\s+pr\s+merge\s+(\d+)\b/.exec(command)?.[1] ?? /#(\d+)\b/.exec(result.output)?.[1];
        const number = pr?.number ?? (numbered ? Number(numbered) : null);
        add(call.id, "pr_merged", true, { command: cmd, url: pr?.url ?? null, number });
      }
      if (facts.deploy && exited) add(call.id, "deploy", true, { command: cmd });
    }
  }
  return out;
}
