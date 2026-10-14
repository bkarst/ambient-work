#!/usr/bin/env python3
"""Connects the coding agents on this machine to Ambiently.

    connect.py --router URL --dashboard URL --token TOKEN     connect, then tell the dashboard who you are
    connect.py ... --hooks-only                                capture Claude Code through its hooks instead
    connect.py ... --key awk_...                               also connect OpenCode, with your personal router key
    connect.py status --router URL --dashboard URL --token TOKEN
    connect.py disconnect                                      undo every change this made

It finds Claude Code and Codex, points each at the router, and registers the account each is signed
in to, so your work shows up under your name with nothing for an admin to do. OpenCode runs on the
org's provider keys, so it needs a router key of your own, made on the Setup page and given with
--key: OpenCode's Anthropic and OpenAI providers are pointed at the router with it, and a small
plugin (~/.config/opencode/plugins/ambient-work.js) adds each command's exit code and the branch to
what OpenCode sends the router. It needs Python 3.8 or later and nothing else.

Claude Code's Remote Control does not work through the router. With --hooks-only, Claude Code keeps
talking to Anthropic directly, and this file copies itself to `~/.claude/hooks/` and runs on Claude
Code's hooks (`connect.py hook`): it sends the dashboard each prompt, what each shell command and
file edit did, the agent's closing reply, and the tokens each model request used, read from the
session's own record on this machine. A file edit is reported by its path only.

Cursor's agent makes its model requests from Cursor's own servers, which the router cannot stand in
for, so Cursor is always captured through its hooks, with or without --hooks-only: this file copies
itself to `~/.cursor/hooks/` and runs on the hooks in `~/.cursor/hooks.json` (`connect.py hook
--harness cursor`), sending the same things, with the tokens each turn used as Cursor reports them.

What it reads: which account each agent is signed in to (an ID and your email). It never reads or
sends a password, an API key or a login token. What it writes: `~/.claude/settings.json`,
`~/.codex/config.toml`, `~/.config/opencode/opencode.json` and `~/.cursor/hooks.json`, each backed
up first, OpenCode's plugin, and its own notes in `~/.ambient-work/`.
"""

from __future__ import annotations

import argparse
import base64
import calendar
import contextlib
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import time
import uuid
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional, Tuple

HEADER = "x-litellm-api-key"
# How a block this command wrote starts. Blocks are found by this alone, so any wording BEGIN had when
# one was written still matches.
MARK = "# >>> ambient-work"
BEGIN = MARK + " (managed by the Ambiently install command; `connect.py disconnect` removes it)"
END = "# <<< ambient-work"
KEPT = "# ambient-work kept: "
CLAUDE_ENV = ("ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS", "ENABLE_TOOL_SEARCH")
HOOK_SCRIPT = "ambient-work.py"
# OpenCode's built-in providers the router stands in for, and the wire format each speaks. Neither is
# Chat Completions, where OpenCode sends no cache hints and the same work costs several times more.
OPENCODE_PROVIDERS = (("anthropic", "Messages"), ("openai", "Responses"))
# The OpenCode releases a real session was captured from and checked against.
OPENCODE_VERIFIED = ("1.18.34", "1.18.35")
# The tools whose results say anything about where a task stands; the hook is not run for the others.
SHELL_TOOLS = ("Bash",)
EDIT_TOOLS = ("Edit", "Write", "MultiEdit", "NotebookEdit")
TOOL_MATCHER = "|".join(SHELL_TOOLS + EDIT_TOOLS)
# (event, tool matcher, in the background). Background hooks never keep Claude Code waiting, but it
# starts them a second or more late and in no fixed order (2.1.292). The prompt's runs in the
# foreground, a tenth of a second before the request goes out, so a turn's prompt is always queued
# ahead of everything in the turn. The two that fire as a session stops run in the foreground too,
# since Claude Code does not wait for background hooks when it exits. Foreground hooks only write to
# disk and leave the sending to a detached process.
CLAUDE_HOOKS = (
    ("SessionStart", None, True),
    ("UserPromptSubmit", None, False),
    ("PostToolUse", TOOL_MATCHER, True),
    ("PostToolUseFailure", TOOL_MATCHER, True),
    ("Stop", None, False),
    ("SessionEnd", None, False),
)
# Cursor's tools as its hooks name them (Claude Code's Bash is its Shell, and Edit its Write).
CURSOR_SHELL_TOOLS = ("Shell",)
CURSOR_EDIT_TOOLS = ("Write", "Delete")
CURSOR_TOOL_MATCHER = "|".join(CURSOR_SHELL_TOOLS + CURSOR_EDIT_TOOLS)
# (event, tool matcher), as Cursor's hooks reference names them. Cursor waits for each hook but the
# first and last, so they only write to disk and leave the sending to a detached process. The
# closing reply comes from `afterAgentResponse`, which the editor runs and the CLI does not; the
# turn's tokens come with `stop`.
CURSOR_HOOKS = (
    ("sessionStart", None),
    ("beforeSubmitPrompt", None),
    ("postToolUse", CURSOR_TOOL_MATCHER),
    ("postToolUseFailure", CURSOR_TOOL_MATCHER),
    ("afterAgentResponse", None),
    ("stop", None),
    ("sessionEnd", None),
)
# After these a session may sit idle, so their sender waits its turn rather than leave the events for the next hook.
CURSOR_LAST = ("stop", "sessionEnd")
TEXT_LIMIT = 20_000

# OpenCode's plugin, written to ~/.config/opencode/plugins/. OpenCode keeps a shell command's exit code
# out of what it sends the model, and names no branch; this adds both to each request it sends the
# router, with the repository as git names it. Headers go to the router only, never to a provider.
OPENCODE_PLUGIN = """// Ambiently (written by its install command; `connect.py disconnect` removes it).
// Adds to each request OpenCode sends the router what the model never sees: the exit code of each
// shell command the agent ran, and the branch and repository the session works in.
const ROUTER = __ROUTER__

function repoName(remote) {
  let path
  if (remote.includes("://")) {
    try {
      const url = new URL(remote)
      if (!url.hostname) return ""
      path = url.pathname
    } catch {
      return ""
    }
  } else if (remote.includes(":") && !remote.startsWith("/") && !remote.startsWith(".")) {
    path = remote.slice(remote.indexOf(":") + 1)
  } else {
    return ""
  }
  const parts = path.split("/").filter(Boolean)
  if (parts.length < 2) return ""
  return `${parts[parts.length - 2]}/${parts[parts.length - 1].replace(/\\.git$/, "")}`
}

const printable = (value) => (/^[\\x20-\\x7e]{1,200}$/.test(value) ? value : "")

export const Ambiently = async ({ $, directory }) => {
  const exits = new Map()
  const git = async (...args) => {
    try {
      return (await $`git -C ${directory} ${args}`.quiet().nothrow().text()).trim()
    } catch {
      return ""
    }
  }
  return {
    "tool.execute.after": async (input, output) => {
      const code = output?.metadata?.exit
      if (typeof code !== "number" || !input?.callID) return
      const seen = exits.get(input.sessionID) ?? []
      seen.push([input.callID, code])
      exits.set(input.sessionID, seen.slice(-32))
    },
    "chat.headers": async (input, output) => {
      try {
        if (!String(input?.provider?.options?.baseURL ?? "").startsWith(ROUTER)) return
        const seen = exits.get(input.sessionID)
        if (seen?.length) output.headers["x-ambient-work-exit-codes"] = JSON.stringify(Object.fromEntries(seen))
        const branch = printable(await git("rev-parse", "--abbrev-ref", "HEAD"))
        if (branch && branch !== "HEAD") output.headers["x-ambient-work-branch"] = branch
        const repo = printable(repoName(await git("config", "--get", "remote.origin.url")))
        if (repo) output.headers["x-ambient-work-repo"] = repo
      } catch {
        // Never in the way of a request.
      }
    },
  }
}
"""


def opencode_plugin(router: str) -> str:
    return OPENCODE_PLUGIN.replace("__ROUTER__", json.dumps(router))


OUTPUT_LIMIT = 8_000
OUTBOX_LIMIT = 20 * 1024 * 1024
# A queue whose oldest event has waited this long, with later ones queued behind it, is stuck: the
# hooks since have tried to send it and the dashboard took none of it.
STUCK_AFTER = 10 * 60


class Skip(Exception):
    """This agent cannot be connected as it stands; the message says why and what to do."""


@dataclass
class Login:
    """How an agent is signed in. `plan` is a subscription sign-in; an API key needs a personal router key."""

    kind: str  # "plan" | "api-key" | "none" | "router-key" | "cursor" (its own sign-in; the email, when found)
    provider: str = ""
    account_id: str = ""
    email: str = ""
    name: str = ""


@dataclass
class Agent:
    key: str
    label: str
    installed: bool
    login: Login
    config: Path
    notes: List[str] = field(default_factory=list)


# -- reading what is there -----------------------------------------------------------------------


def read_json(path: Path) -> Dict[str, Any]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def jwt_claims(token: str) -> Dict[str, Any]:
    """The claims of a JWT, unverified. Only used to read the email on the user's own login."""
    try:
        body = token.split(".")[1]
        return json.loads(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)))
    except (IndexError, ValueError):
        return {}


def detect_claude(home: Path) -> Agent:
    state = read_json(home / ".claude.json")
    settings = home / ".claude" / "settings.json"
    account = state.get("oauthAccount") if isinstance(state.get("oauthAccount"), dict) else {}
    if account.get("accountUuid"):
        login = Login("plan", "anthropic", str(account["accountUuid"]), str(account.get("emailAddress") or ""), str(account.get("displayName") or account.get("fullName") or ""))
    elif state or settings.exists():
        login = Login("api-key")
    else:
        login = Login("none")
    installed = bool(shutil.which("claude")) or bool(state) or (home / ".claude").exists()
    return Agent("claude", "Claude Code", installed, login, settings)


def detect_codex(home: Path) -> Agent:
    auth = read_json(home / ".codex" / "auth.json")
    tokens = auth.get("tokens") if isinstance(auth.get("tokens"), dict) else {}
    if tokens.get("account_id"):
        claims = jwt_claims(str(tokens.get("id_token") or ""))
        login = Login("plan", "openai", str(tokens["account_id"]), str(claims.get("email") or ""), str(claims.get("name") or ""))
    elif auth.get("OPENAI_API_KEY"):
        login = Login("api-key")
    else:
        login = Login("none")
    installed = bool(shutil.which("codex")) or (home / ".codex").exists()
    return Agent("codex", "Codex", installed, login, home / ".codex" / "config.toml")


def opencode_dir(home: Path) -> Path:
    """Where OpenCode reads its global config: under XDG_CONFIG_HOME when set for this home."""
    xdg = os.environ.get("XDG_CONFIG_HOME")
    return (Path(xdg) if xdg and home == Path.home() else home / ".config") / "opencode"


def opencode_version() -> str:
    """The release of the OpenCode on PATH, or "" if there is none or it does not say."""
    binary = shutil.which("opencode")
    if not binary:
        return ""
    try:
        done = subprocess.run([binary, "--version"], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=15)
    except (OSError, subprocess.SubprocessError):
        return ""
    found = re.search(r"\b(\d+\.\d+\.\d+)\b", done.stdout)
    return found.group(1) if found else ""


def detect_opencode(home: Path) -> Agent:
    # OpenCode signs in to no provider of ours: it runs on a personal router key, given with --key.
    installed = bool(shutil.which("opencode")) or opencode_dir(home).exists() or (home / ".opencode" / "bin" / "opencode").exists()
    return Agent("opencode", "OpenCode", installed, Login("router-key"), opencode_dir(home) / "opencode.json")


def cursor_email(home: Path) -> str:
    """The email Cursor is signed in with: the editor keeps it in its state database, the CLI in its
    config. Only that one entry is read, never the login token stored beside it."""
    for app_dir in (home / "Library" / "Application Support" / "Cursor", home / ".config" / "Cursor", home / "AppData" / "Roaming" / "Cursor"):
        db = app_dir / "User" / "globalStorage" / "state.vscdb"
        if not db.is_file():
            continue
        try:
            import sqlite3

            with contextlib.closing(sqlite3.connect(f"file:{urllib.parse.quote(str(db))}?mode=ro", uri=True, timeout=1)) as conn:
                row = conn.execute("SELECT value FROM ItemTable WHERE key = 'cursorAuth/cachedEmail'").fetchone()
        except Exception:  # noqa: BLE001 - no sqlite3 in this Python, or a database Cursor is busy with
            continue
        if row and isinstance(row[0], str) and "@" in row[0]:
            return row[0].strip()
    auth = read_json(home / ".cursor" / "cli-config.json").get("authInfo")
    return str(auth.get("email") or "") if isinstance(auth, dict) else ""


def detect_cursor(home: Path) -> Agent:
    # Signed in to Cursor, not to a provider: its hooks say whose a session is, through the hook token.
    installed = bool(shutil.which("cursor") or shutil.which("cursor-agent")) or (home / ".cursor").exists()
    return Agent("cursor", "Cursor", installed, Login("cursor", email=cursor_email(home) if installed else ""), home / ".cursor" / "hooks.json")


def detect(home: Path) -> List[Agent]:
    return [detect_claude(home), detect_codex(home), detect_opencode(home), detect_cursor(home)]


# -- writing -------------------------------------------------------------------------------------


def write_text(path: Path, text: str, dry_run: bool) -> None:
    """Writes beside the target and renames, after keeping one copy of what was there before."""
    if dry_run:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    backup = path.with_name(path.name + ".before-ambient-work")
    if path.exists() and not backup.exists():
        shutil.copy2(path, backup)
    tmp = path.with_name(path.name + ".ambient-tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


def merge_headers(existing: str, token: str) -> str:
    """Claude Code takes extra headers one per line. Ours replaces any earlier one of the same name."""
    kept = [line for line in existing.splitlines() if line.strip() and not line.lower().startswith(HEADER + ":")]
    return "\n".join(kept + [f"{HEADER}: Bearer {token}"])


def claude_settings(agent: Agent) -> Dict[str, Any]:
    settings = read_json(agent.config) if agent.config.exists() else {}
    if agent.config.exists() and not settings and agent.config.read_text(encoding="utf-8").strip() not in ("", "{}"):
        raise Skip(f"{agent.config} is not valid JSON; fix it and run this again")
    return settings


def connect_claude(agent: Agent, router: str, token: str, state: Dict[str, Any], dry_run: bool) -> List[str]:
    settings = claude_settings(agent)
    # Hooks from an earlier --hooks-only run go: the router captures these sessions now.
    unhooked = drop_hooks(settings, agent.config.parent.parent, state, dry_run)
    env = settings.get("env") if isinstance(settings.get("env"), dict) else {}
    # Any of these replaces the plan login, and the work would then be billed to whoever owns that key.
    blockers = [name for name in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN") if env.get(name) or os.environ.get(name)]
    if settings.get("apiKeyHelper"):
        blockers.append("apiKeyHelper")
    if blockers:
        raise Skip(f"{', '.join(blockers)} is set, which replaces your plan sign-in. Remove it, or ask an admin for a personal router key")

    wanted = {"ANTHROPIC_BASE_URL": router, "ANTHROPIC_CUSTOM_HEADERS": merge_headers(str(env.get("ANTHROPIC_CUSTOM_HEADERS") or ""), token), "ENABLE_TOOL_SEARCH": "true"}
    if all(env.get(k) == v for k, v in wanted.items()) and not unhooked:
        return ["already connected"]
    # What was there before, kept once, so that disconnect puts it back.
    state.setdefault("claude", {name: env.get(name) for name in CLAUDE_ENV})
    settings["env"] = {**env, **wanted}
    write_text(agent.config, json.dumps(settings, indent=2) + "\n", dry_run)
    return [f"{'would write' if dry_run else 'wrote'} {agent.config}", "tool search is on, so each request stays the size it is without the router"]


def restore_env(settings: Dict[str, Any], before: Dict[str, Any]) -> None:
    """Puts back the variables pointing Claude Code at the router as they were before."""
    env = dict(settings.get("env") or {})
    for name in CLAUDE_ENV:
        if before.get(name) is None:
            env.pop(name, None)
        else:
            env[name] = before[name]
    if env:
        settings["env"] = env
    else:
        settings.pop("env", None)


def disconnect_claude(agent: Agent, state: Dict[str, Any], dry_run: bool) -> List[str]:
    before = state.pop("claude", None)
    if not agent.config.exists():
        return []
    settings = read_json(agent.config)
    unhooked = drop_hooks(settings, agent.config.parent.parent, state, dry_run)
    if before is None and not unhooked:
        return []
    if before is not None:
        restore_env(settings, before)
    write_text(agent.config, json.dumps(settings, indent=2) + "\n", dry_run)
    return [f"restored {agent.config}"]


def hook_script(home: Path) -> Path:
    return home / ".claude" / "hooks" / HOOK_SCRIPT


def is_ours(group: Any) -> bool:
    return isinstance(group, dict) and any(isinstance(h, dict) and HOOK_SCRIPT in str(h.get("command") or "") for h in group.get("hooks") or [])


def drop_hooks(settings: Dict[str, Any], home: Path, state: Dict[str, Any], dry_run: bool) -> bool:
    """Takes out the hooks this command added, and Claude Code's copy of the forwarder. Whatever else is in `hooks` stays."""
    hooks = settings.get("hooks") if isinstance(settings.get("hooks"), dict) else {}
    kept = {event: [g for g in groups if not is_ours(g)] if isinstance(groups, list) else groups for event, groups in hooks.items()}
    kept = {event: groups for event, groups in kept.items() if groups != []}
    found = state.pop("claude_hooks", None) is not None or kept != hooks
    if not found:
        return False
    if kept:
        settings["hooks"] = kept
    else:
        settings.pop("hooks", None)
    if not dry_run:
        with contextlib.suppress(OSError):
            hook_script(home).unlink()
    return True


def hooked(home: Path) -> bool:
    """Whether a harness on this machine still runs the forwarder."""
    configs = (home / ".claude" / "settings.json", cursor_config_path(home))
    return any(path.exists() and HOOK_SCRIPT in path.read_text(encoding="utf-8") for path in configs)


def tidy_hook_files(home: Path) -> None:
    """Once no harness runs the forwarder, the files it shares go: its token, its queue and where it stopped reading."""
    if hooked(home):
        return
    for path in (hook_config_path(home), outbox_path(home)):
        with contextlib.suppress(OSError):
            path.unlink()
    shutil.rmtree(hook_dir(home) / "hook-state", ignore_errors=True)


def connect_claude_hooks(agent: Agent, state: Dict[str, Any], dry_run: bool) -> List[str]:
    """Leaves Claude Code talking to Anthropic directly and has its hooks report each session instead."""
    home = agent.config.parent.parent
    settings = claude_settings(agent)
    notes: List[str] = []
    if "claude" in state:
        # An earlier run pointed it at the router; that is undone first.
        restore_env(settings, state.pop("claude"))
        notes.append("Claude Code no longer goes through the router")
    env = settings.get("env") if isinstance(settings.get("env"), dict) else {}
    if env.get("ANTHROPIC_BASE_URL"):
        raise Skip(f"ANTHROPIC_BASE_URL is set in {agent.config}, so its sessions do not reach Anthropic directly and Remote Control refuses them. Remove it and run this again")

    before = json.dumps(settings.get("hooks"), sort_keys=True)
    drop_hooks(settings, home, {}, True)
    hooks = settings.setdefault("hooks", {})
    command = f'python3 "{hook_script(home)}" hook'
    for event, matcher, background in CLAUDE_HOOKS:
        entry: Dict[str, Any] = {"type": "command", "command": command, "timeout": 10}
        if background:
            entry["async"] = True
        hooks.setdefault(event, []).append({**({"matcher": matcher} if matcher else {}), "hooks": [entry]})
    script = hook_script(home)
    current = script.exists() and script.read_bytes() == Path(__file__).read_bytes()
    state["claude_hooks"] = True
    if not notes and current and json.dumps(hooks, sort_keys=True) == before:
        return ["already connected through hooks"]
    if not dry_run:
        script.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(Path(__file__), script)
        script.chmod(0o755)
    write_text(agent.config, json.dumps(settings, indent=2) + "\n", dry_run)
    verb = "would write" if dry_run else "wrote"
    return notes + [f"{verb} {agent.config} and {script}", "it talks to Anthropic directly, so Remote Control works, and its hooks report each session"]


def cursor_config_path(home: Path) -> Path:
    return home / ".cursor" / "hooks.json"


def cursor_hook_script(home: Path) -> Path:
    return home / ".cursor" / "hooks" / HOOK_SCRIPT


def drop_cursor_hooks(config: Dict[str, Any]) -> bool:
    """Takes out the hooks this command added to Cursor's hooks file. Whatever else is in it stays."""
    hooks = config.get("hooks") if isinstance(config.get("hooks"), dict) else {}
    ours = lambda entry: isinstance(entry, dict) and HOOK_SCRIPT in str(entry.get("command") or "")  # noqa: E731
    kept = {event: [e for e in entries if not ours(e)] if isinstance(entries, list) else entries for event, entries in hooks.items()}
    kept = {event: entries for event, entries in kept.items() if entries != []}
    if kept == hooks:
        return False
    if kept:
        config["hooks"] = kept
    else:
        config.pop("hooks", None)
    return True


def connect_cursor_hooks(agent: Agent, state: Dict[str, Any], dry_run: bool) -> List[str]:
    """Has Cursor's hooks report each session. Its agent's requests leave from Cursor's servers, so the router never sees them."""
    home = agent.config.parent.parent
    config = read_json(agent.config) if agent.config.exists() else {}
    if agent.config.exists() and not config and agent.config.read_text(encoding="utf-8").strip() not in ("", "{}"):
        raise Skip(f"{agent.config} is not valid JSON; fix it and run this again")
    if "hooks" in config and not isinstance(config["hooks"], dict):
        raise Skip(f"`hooks` in {agent.config} is not an object; fix it and run this again")

    before = json.dumps(config, sort_keys=True)
    drop_cursor_hooks(config)
    config.setdefault("version", 1)
    hooks = config.setdefault("hooks", {})
    script = cursor_hook_script(home)
    command = f'python3 "{script}" hook --harness cursor'
    for event, matcher in CURSOR_HOOKS:
        hooks.setdefault(event, []).append({"command": command, **({"matcher": matcher} if matcher else {})})
    current = script.exists() and script.read_bytes() == Path(__file__).read_bytes()
    state["cursor_hooks"] = True
    if current and json.dumps(config, sort_keys=True) == before:
        return ["already connected through hooks"]
    if not dry_run:
        script.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(Path(__file__), script)
        script.chmod(0o755)
    write_text(agent.config, json.dumps(config, indent=2) + "\n", dry_run)
    verb = "would write" if dry_run else "wrote"
    return [f"{verb} {agent.config} and {script}", "its agent's requests leave from Cursor's servers, where the router cannot stand in, so its hooks report each session"]


def disconnect_cursor(agent: Agent, state: Dict[str, Any], dry_run: bool) -> List[str]:
    state.pop("cursor_hooks", None)
    script = cursor_hook_script(agent.config.parent.parent)
    if not dry_run:
        with contextlib.suppress(OSError):
            script.unlink()
    if not agent.config.exists():
        return []
    config = read_json(agent.config)
    if not drop_cursor_hooks(config):
        return []
    if set(config) <= {"version"} and not agent.config.with_name(agent.config.name + ".before-ambient-work").exists():
        # This command made the file, and nothing else is in it.
        if not dry_run:
            agent.config.unlink()
        return [f"removed {agent.config}"]
    write_text(agent.config, json.dumps(config, indent=2) + "\n", dry_run)
    return [f"restored {agent.config}"]


def strip_managed(text: str) -> str:
    """The config without the blocks this command wrote, and with what it set aside put back."""
    out: List[str] = []
    inside = False
    for line in text.split("\n"):
        if line.startswith(MARK):
            inside = True
        elif inside and line.strip() == END:
            inside = False
        elif not inside:
            out.append(line[len(KEPT):] if line.startswith(KEPT) else line)
    return "\n".join(out).strip("\n")


def codex_config(original: str, router: str, token: str) -> str:
    """Codex's user-level config with its provider set to the router.

    `model_provider` is a top-level key, so it has to come before the first table; the provider's own
    table goes at the end. A `model_provider` the user already had is set aside, not deleted.
    """
    lines = strip_managed(original).split("\n") if strip_managed(original) else []
    if any(line.strip().startswith("[model_providers.ambient]") for line in lines):
        raise Skip("~/.codex/config.toml already has a [model_providers.ambient] table that this command did not write")
    first_table = next((i for i, line in enumerate(lines) if line.lstrip().startswith("[")), len(lines))
    for i in range(first_table):
        if lines[i].split("=")[0].strip() == "model_provider":
            lines[i] = KEPT + lines[i]
    top = [BEGIN, 'model_provider = "ambient"', END, ""]
    provider = [
        "",
        BEGIN,
        "[model_providers.ambient]",
        'name = "Ambiently"',
        # A ChatGPT sign-in goes through the router's pass-through route, which forwards the login as it is.
        f'base_url = "{router}/codex"',
        'wire_api = "responses"',
        "requires_openai_auth = true",
        f'http_headers = {{ "{HEADER}" = "Bearer {token}" }}',
        END,
    ]
    return "\n".join(top + lines + provider) + "\n"


def connect_codex(agent: Agent, router: str, token: str, state: Dict[str, Any], dry_run: bool) -> List[str]:
    original = agent.config.read_text(encoding="utf-8") if agent.config.exists() else ""
    updated = codex_config(original, router, token)
    if updated == original:
        return ["already connected"]
    state["codex"] = True
    write_text(agent.config, updated, dry_run)
    return [f"{'would write' if dry_run else 'wrote'} {agent.config}"]


def disconnect_codex(agent: Agent, state: Dict[str, Any], dry_run: bool) -> List[str]:
    state.pop("codex", None)
    if not agent.config.exists():
        return []
    original = agent.config.read_text(encoding="utf-8")
    restored = strip_managed(original)
    if restored + "\n" == original or restored == original:
        return []
    write_text(agent.config, restored + "\n" if restored else "", dry_run)
    return [f"restored {agent.config}"]


def version_tuple(version: str) -> tuple:
    return tuple(int(part) for part in version.split(".") if part.isdigit())


def opencode_version_note(version: str) -> str:
    """What to say about the OpenCode release found, if anything."""
    if not version or version in OPENCODE_VERIFIED:
        return ""
    if version_tuple(version) < min(version_tuple(v) for v in OPENCODE_VERIFIED):
        return f"OpenCode {version} is older than any release Ambiently was checked against ({', '.join(OPENCODE_VERIFIED)}); update it with `opencode upgrade`"
    return f"OpenCode {version} is newer than any release Ambiently was checked against ({', '.join(OPENCODE_VERIFIED)}); tell your admin if its work looks wrong on the board"


def check_router_key(router: str, key: str) -> None:
    """Asks the router whether it takes the key, so a mistyped or revoked one is caught now."""
    request = urllib.request.Request(f"{router}/v1/models", headers={"authorization": f"Bearer {key}"})
    try:
        with urllib.request.urlopen(request, timeout=10):
            return
    except urllib.error.HTTPError as err:
        if err.code in (401, 403):
            raise Skip("the router refused the key. Make a new one on the Setup page") from None
        raise Skip(f"the router could not check the key (HTTP {err.code})") from None
    except (urllib.error.URLError, OSError) as err:
        raise Skip(f"the router could not check the key: {getattr(err, 'reason', err)}") from None


def plugin_path(agent: Agent) -> Path:
    return agent.config.parent / "plugins" / "ambient-work.js"


def connect_opencode(agent: Agent, router: str, key: str, state: Dict[str, Any], dry_run: bool) -> List[str]:
    if not key:
        raise Skip("it runs on the org's provider keys, so it needs a router key of your own. Make one on the Setup page and run this again with --key")
    if agent.config.with_suffix(".jsonc").exists():
        raise Skip(f"{agent.config.with_suffix('.jsonc')} is JSON with comments, which this command does not edit. Point its anthropic and openai providers at {router}/v1 by hand")
    settings = read_json(agent.config) if agent.config.exists() else {}
    if agent.config.exists() and not settings and agent.config.read_text(encoding="utf-8").strip() not in ("", "{}"):
        raise Skip(f"{agent.config} is not valid JSON; fix it and run this again")
    check_router_key(router, key)

    notes: List[str] = []
    providers = settings.get("provider") if isinstance(settings.get("provider"), dict) else {}
    # What was there before, kept once, so that disconnect puts it back.
    kept = state.setdefault("opencode", {"providers": {name: providers.get(name) for name, _ in OPENCODE_PROVIDERS}})
    for name, _ in OPENCODE_PROVIDERS:
        entry = dict(providers.get(name) or {})
        entry["options"] = {**(entry.get("options") if isinstance(entry.get("options"), dict) else {}), "baseURL": f"{router}/v1", "apiKey": key}
        providers[name] = entry
    for name, entry in providers.items():
        options = entry.get("options") if isinstance(entry, dict) and isinstance(entry.get("options"), dict) else {}
        if str(options.get("baseURL") or "").startswith(router) and entry.get("npm") == "@ai-sdk/openai-compatible":
            notes.append(f"provider {name} reaches the router over Chat Completions, where the same work costs several times more; use @ai-sdk/openai or @ai-sdk/anthropic")
    settings["provider"] = providers
    plugin = opencode_plugin(router)
    current = plugin_path(agent).exists() and plugin_path(agent).read_text(encoding="utf-8") == plugin
    text = json.dumps(settings, indent=2) + "\n"
    unchanged = current and agent.config.exists() and agent.config.read_text(encoding="utf-8") == text
    kept["plugin"] = True
    note = opencode_version_note(opencode_version())
    if unchanged:
        return ["already connected"] + notes + ([note] if note else [])
    write_text(agent.config, text, dry_run)
    if not dry_run:
        plugin_path(agent).parent.mkdir(parents=True, exist_ok=True)
        plugin_path(agent).write_text(plugin, encoding="utf-8")
    verb = "would write" if dry_run else "wrote"
    formats = " and ".join(f"{name} over {wire}" for name, wire in OPENCODE_PROVIDERS)
    return [f"{verb} {agent.config} and its plugin", f"{formats}, through the router with your key"] + notes + ([note] if note else [])


def disconnect_opencode(agent: Agent, state: Dict[str, Any], dry_run: bool) -> List[str]:
    before = state.pop("opencode", None)
    done: List[str] = []
    if plugin_path(agent).exists():
        if not dry_run:
            plugin_path(agent).unlink()
        done.append(f"removed {plugin_path(agent)}")
    if before is None or not agent.config.exists():
        return done
    settings = read_json(agent.config)
    providers = dict(settings.get("provider") or {})
    for name, entry in (before.get("providers") or {}).items():
        if entry is None:
            providers.pop(name, None)
        else:
            providers[name] = entry
    if providers:
        settings["provider"] = providers
    else:
        settings.pop("provider", None)
    write_text(agent.config, json.dumps(settings, indent=2) + "\n", dry_run)
    return done + [f"restored {agent.config}"]


CONNECT = {"claude": connect_claude, "codex": connect_codex}
DISCONNECT = {"claude": disconnect_claude, "codex": disconnect_codex, "opencode": disconnect_opencode, "cursor": disconnect_cursor}


# -- talking to the dashboard --------------------------------------------------------------------


def call(method: str, url: str, token: str = "", body: Optional[Dict[str, Any]] = None, timeout: float = 15) -> Dict[str, Any]:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"content-type": "application/json", **({"authorization": f"Bearer {token}"} if token else {})}
    request = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            text = response.read().decode("utf-8") or "{}"
    except urllib.error.HTTPError as err:
        try:
            message = json.loads(err.read().decode("utf-8")).get("error")
        except ValueError:
            message = None
        raise RuntimeError(message or f"HTTP {err.code}") from None
    except (urllib.error.URLError, OSError) as err:
        raise RuntimeError(f"cannot reach {urllib.parse.urlsplit(url).netloc}: {getattr(err, 'reason', err)}") from None
    try:
        parsed = json.loads(text)
    except ValueError:
        parsed = {}
    return parsed if isinstance(parsed, dict) else {}


def enrollment(agents: List[Agent], email: str, hooks: bool = False) -> Optional[Dict[str, Any]]:
    """What to tell the dashboard: the accounts the agents are signed in to, and whose they are.

    A machine whose sessions are captured through hooks may have no provider account to tell (Cursor
    signs in to Cursor); its hook token says whose its sessions are, so the email is enough.
    """
    plans = [a.login for a in agents if a.login.kind == "plan"]
    logins = plans + [a.login for a in agents if a.login.kind == "cursor"]
    address = email or next((p.email for p in logins if p.email), "")
    if not (plans or hooks) or not address:
        return None
    name = next((p.name for p in logins if p.name), "")
    return {"email": address, **({"name": name} if name else {}), "accounts": [{"provider": p.provider, "accountId": p.account_id} for p in plans]}


def status_of(dashboard: str, token: str, login: Login) -> Dict[str, Any]:
    query = urllib.parse.urlencode({"provider": login.provider, "accountId": login.account_id})
    return call("GET", f"{dashboard}/api/v1/enroll?{query}", token)


# -- the hook forwarder ---------------------------------------------------------------------------
#
# What Claude Code runs on each hook event once connected with --hooks-only (`connect.py hook`), and
# Cursor once connected at all (`connect.py hook --harness cursor`). It must never fail, print
# anything (Claude Code reads a hook's output; Cursor gets `{}`, an answer that asks for nothing) or
# keep the agent waiting, so it swallows every error and notes it in ~/.ambient-work/hook.log.
# Events wait in an outbox on disk until the dashboard has them.


def hook_dir(home: Path) -> Path:
    return home / ".ambient-work"


def hook_config_path(home: Path) -> Path:
    return hook_dir(home) / "hooks.json"


def outbox_path(home: Path) -> Path:
    return hook_dir(home) / "outbox.jsonl"


def write_hook_config(home: Path, dashboard: str, token: str) -> None:
    """Where to send events and the token to send them with, readable by this user only."""
    path = hook_config_path(home)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump({"dashboard": dashboard, "token": token}, f)


@contextlib.contextmanager
def file_lock(path: Path, wait: bool = True) -> Iterator[bool]:
    """An exclusive lock among the forwarders running at once. Yields False if `wait` is off and it is taken."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "a", encoding="utf-8") as f:
        try:
            import fcntl
        except ImportError:  # Windows has no flock; there the forwarders take their chances.
            yield True
            return
        try:
            fcntl.flock(f.fileno(), fcntl.LOCK_EX | (0 if wait else fcntl.LOCK_NB))
        except OSError:
            yield False
            return
        try:
            yield True
        finally:
            fcntl.flock(f.fileno(), fcntl.LOCK_UN)


def now_iso() -> str:
    now = time.time()
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(now)) + f".{int(now * 1000) % 1000:03d}Z"


def routed() -> bool:
    """Whether this session goes through the router or another gateway, which then sees it itself."""
    base = os.environ.get("ANTHROPIC_BASE_URL", "")
    return bool(base) and (urllib.parse.urlsplit(base).hostname or "") != "api.anthropic.com"


def git(cwd: str, *args: str) -> str:
    try:
        done = subprocess.run(["git", "-C", cwd, *args], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=2)
    except (OSError, subprocess.SubprocessError):
        return ""
    return done.stdout.strip() if done.returncode == 0 else ""


def repo_name(remote: str) -> str:
    """`acme/payments-api` from any form of a remote URL. A user name or token in the URL is never kept."""
    if "://" in remote:
        url = urllib.parse.urlsplit(remote)
        # A remote on this machine (file://, or a plain path) names no hosted repository.
        if not url.hostname:
            return ""
        path = url.path
    elif ":" in remote and not remote.startswith(("/", ".")):
        path = remote.split(":", 1)[1]
    else:
        return ""
    parts = [p for p in path.strip("/").split("/") if p]
    if len(parts) < 2:
        return ""
    name = parts[-1][:-4] if parts[-1].endswith(".git") else parts[-1]
    return f"{parts[-2]}/{name}"


def place(cwd: str) -> Dict[str, str]:
    """Where the session works: its directory, branch and repository, as git names them."""
    if not cwd:
        return {}
    out = {"cwd": cwd}
    branch = git(cwd, "rev-parse", "--abbrev-ref", "HEAD")
    if branch and branch != "HEAD":
        out["branch"] = branch
    repo = repo_name(git(cwd, "config", "--get", "remote.origin.url"))
    if repo:
        out["repo"] = repo
    return out


def clip(text: str, limit: int = OUTPUT_LIMIT) -> str:
    """Long output keeps its start and its end, where commit lines and test totals are."""
    if len(text) <= limit:
        return text
    half = limit // 2
    return f"{text[:half]}\n…\n{text[-half:]}"


def tool_data(p: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """What a tool did, for the status rules: a command and its output, or which file was edited. Never a file's contents."""
    tool = str(p.get("tool_name") or "")
    given = p.get("tool_input") if isinstance(p.get("tool_input"), dict) else {}
    failed = p.get("hook_event_name") == "PostToolUseFailure"
    if tool in SHELL_TOOLS:
        response = p.get("tool_response")
        if failed:
            output = str(p.get("error") or "")
            exited = re.match(r"Exit code (\d+)", output)
            code: Optional[int] = int(exited.group(1)) if exited else None
        elif isinstance(response, dict):
            output = "\n".join(str(response.get(k)) for k in ("stdout", "stderr") if response.get(k))
            code = None if response.get("interrupted") else 0
        else:
            output, code = str(response or ""), None
        data: Dict[str, Any] = {"input": {"command": clip(str(given.get("command") or ""), 4000)}, "output": clip(output), "exitCode": code}
    elif tool in EDIT_TOOLS:
        data = {"input": {"file_path": str(given.get("file_path") or given.get("notebook_path") or "")}, "output": "", "exitCode": None}
    else:
        return None
    data.update({"toolUseId": p.get("tool_use_id"), "tool": tool, "ok": not failed, "promptId": p.get("prompt_id")})
    if p.get("agent_id"):
        data["agentId"] = p["agent_id"]
    return data


def hook_events(p: Dict[str, Any]) -> List[Dict[str, Any]]:
    """The event Claude Code reported, as the dashboard takes it."""
    name = p.get("hook_event_name")
    cwd = os.environ.get("CLAUDE_PROJECT_DIR") or str(p.get("cwd") or "")
    if name == "SessionStart":
        kind, data = "session_start", {**place(cwd), "source": p.get("source")}
    elif name == "UserPromptSubmit":
        kind, data = "prompt", {**place(cwd), "promptId": p.get("prompt_id"), "prompt": str(p.get("prompt") or "")[:TEXT_LIMIT]}
    elif name in ("PostToolUse", "PostToolUseFailure"):
        kind, found = "tool", tool_data(p)
        if found is None:
            return []
        data = found
    elif name == "Stop":
        kind, data = "stop", {"promptId": p.get("prompt_id"), "lastMessage": str(p.get("last_assistant_message") or "")[:TEXT_LIMIT]}
    elif name == "SessionEnd":
        kind, data = "session_end", {"reason": p.get("reason")}
    else:
        return []
    return [{"id": uuid.uuid4().hex, "kind": kind, "harness": "claude_code", "sessionId": p["session_id"], "at": now_iso(), "data": data}]


def cursor_shell_result(raw: Any) -> Tuple[str, Optional[int]]:
    """A shell command's output and exit code from Cursor's tool result, which comes as JSON text. No code is None, never 0."""
    value = raw
    if isinstance(raw, str):
        try:
            value = json.loads(raw)
        except ValueError:
            return raw, None
    if not isinstance(value, dict):
        return ("" if value is None else str(value)), None
    code = next((value[k] for k in ("exitCode", "exit_code") if isinstance(value.get(k), int) and not isinstance(value.get(k), bool)), None)
    parts = [str(value[k]) for k in ("output", "stdout", "stderr") if isinstance(value.get(k), str) and value[k]]
    # A shape not seen before keeps its text whole, so the output can still speak for itself.
    return ("\n".join(parts) if parts or code is not None else json.dumps(value)), code


def cursor_tool_data(p: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """What a Cursor tool did: a command and its output, or which file was written or deleted. Never a file's contents."""
    tool = str(p.get("tool_name") or "")
    given = p.get("tool_input") if isinstance(p.get("tool_input"), dict) else {}
    failed = p.get("hook_event_name") == "postToolUseFailure"
    # A tool the person refused never ran.
    if failed and p.get("failure_type") == "permission_denied":
        return None
    # One they stopped says nothing about how it would have gone.
    stopped = failed and bool(p.get("is_interrupt"))
    if tool in CURSOR_SHELL_TOOLS:
        if failed:
            output = str(p.get("error_message") or "")
            exited = None if stopped else re.search(r"exit(?:ed with)? code:? (\d+)", output, re.IGNORECASE)
            code: Optional[int] = int(exited.group(1)) if exited else None
        else:
            output, code = cursor_shell_result(p.get("tool_output"))
        data: Dict[str, Any] = {"input": {"command": clip(str(given.get("command") or ""), 4000)}, "output": clip(output), "exitCode": code}
        # Without an exit code a run that finished is not known to have passed: its output has to say so.
        ok: Optional[bool] = None if stopped else False if failed else (True if code is not None else None)
    elif tool in CURSOR_EDIT_TOOLS:
        path = given.get("file_path") or given.get("path") or given.get("target_file") or ""
        data, ok = {"input": {"file_path": str(path)}, "output": "", "exitCode": None}, not failed
    else:
        return None
    data.update({"toolUseId": p.get("tool_use_id"), "tool": tool, "ok": ok, "promptId": p.get("generation_id")})
    return data


def cursor_usage(p: Dict[str, Any], session: str) -> List[Dict[str, Any]]:
    """The tokens a turn used, which Cursor puts on `stop` and `afterAgentResponse`, summed over the turn's model requests.

    Its input count includes the cache reads and writes; here it is what was neither, as Claude Code
    counts it. A subagent's requests are not in it.
    """
    generation = str(p.get("generation_id") or "")
    fields = ("input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens")
    if not generation or not any(isinstance(p.get(k), (int, float)) for k in fields):
        return []
    n = {k: int(p[k]) if isinstance(p.get(k), (int, float)) and p[k] > 0 else 0 for k in fields}
    data: Dict[str, Any] = {
        "requestId": generation, "model": str(p.get("model") or p.get("model_id") or ""),
        "input": max(0, n["input_tokens"] - n["cache_read_tokens"] - n["cache_write_tokens"]), "output": n["output_tokens"],
        "cacheRead": n["cache_read_tokens"], "cacheWrite": n["cache_write_tokens"], "cacheWrite1h": 0, "promptId": generation,
    }
    if p.get("cursor_version"):
        data["version"] = str(p["cursor_version"])[:40]
    # Both events report the same turn; one id makes the dashboard keep it once.
    return [{"id": f"usage:{generation}", "kind": "usage", "harness": "cursor", "sessionId": session, "at": now_iso(), "data": data}]


def cursor_events(p: Dict[str, Any]) -> List[Dict[str, Any]]:
    """The event Cursor reported, as the dashboard takes it. Its conversation is the session, and each prompt's generation the turn."""
    name = p.get("hook_event_name")
    session = str(p.get("conversation_id") or p.get("session_id") or "")
    if not session:
        return []
    roots = p.get("workspace_roots") if isinstance(p.get("workspace_roots"), list) else []
    cwd = os.environ.get("CURSOR_PROJECT_DIR") or (str(roots[0]) if roots else "") or str(p.get("cwd") or "")
    generation = p.get("generation_id")
    usage: List[Dict[str, Any]] = []
    if name == "sessionStart":
        kind, data = "session_start", {**place(cwd), "source": p.get("composer_mode")}
    elif name == "beforeSubmitPrompt":
        kind, data = "prompt", {**place(cwd), "promptId": generation, "prompt": str(p.get("prompt") or "")[:TEXT_LIMIT]}
    elif name in ("postToolUse", "postToolUseFailure"):
        kind, found = "tool", cursor_tool_data(p)
        if found is None:
            return []
        data = found
    elif name == "afterAgentResponse":
        kind, data, usage = "stop", {"promptId": generation, "lastMessage": str(p.get("text") or "")[:TEXT_LIMIT]}, cursor_usage(p, session)
    elif name == "stop":
        kind, data, usage = "stop", {"promptId": generation}, cursor_usage(p, session)
    elif name == "sessionEnd":
        kind, data = "session_end", {"reason": p.get("reason")}
    else:
        return []
    return [{"id": uuid.uuid4().hex, "kind": kind, "harness": "cursor", "sessionId": session, "at": now_iso(), "data": data}] + usage


def usage_events(home: Path, p: Dict[str, Any]) -> List[Dict[str, Any]]:
    """The model requests written to the session's transcript since the last look: model and tokens only.

    Claude Code records each request's usage there, once for every block of its reply, and each
    subagent's in a file of its own. A subagent's file is written while the reply streams, so only a
    line that carries the reply's stop reason holds the final count (2.1.292). Each request is tagged
    with the prompt it answers, from the `promptId` on the user lines before it, so the dashboard need
    not go by the clock. Only whole lines are read; where reading stopped is kept per file.
    """
    transcript = str(p.get("transcript_path") or "")
    if not transcript.endswith(".jsonl") or not os.path.isfile(transcript):
        return []
    session = str(p["session_id"])
    state_file = hook_dir(home) / "hook-state" / (re.sub(r"[^A-Za-z0-9_.-]", "_", session) + ".json")
    offsets = read_json(state_file)
    files = [Path(transcript)] + sorted((Path(transcript[: -len(".jsonl")]) / "subagents").glob("agent-*.jsonl"))
    events: List[Dict[str, Any]] = []
    seen = set()
    for path in files:
        start = int(offsets.get(str(path)) or 0)
        prompt = offsets.get(f"prompt:{path}")
        with open(path, "rb") as f:
            f.seek(start)
            chunk = f.read()
        whole = chunk.rfind(b"\n") + 1
        for line in chunk[:whole].splitlines():
            try:
                entry = json.loads(line)
            except ValueError:
                continue
            if isinstance(entry, dict) and entry.get("type") == "user" and entry.get("promptId"):
                prompt = str(entry["promptId"])
            message = entry.get("message") if isinstance(entry, dict) and entry.get("type") == "assistant" else None
            usage = message.get("usage") if isinstance(message, dict) else None
            request = entry.get("requestId") if isinstance(entry, dict) else None
            model = str(message.get("model") or "") if isinstance(message, dict) else ""
            # Claude Code writes its own error notices as replies from "<synthetic>"; they cost nothing.
            if not isinstance(usage, dict) or not request or request in seen or model.startswith("<") or not message.get("stop_reason"):
                continue
            seen.add(request)
            written = usage.get("cache_creation") if isinstance(usage.get("cache_creation"), dict) else {}
            data = {
                "requestId": request, "model": model,
                "input": usage.get("input_tokens") or 0, "output": usage.get("output_tokens") or 0,
                "cacheRead": usage.get("cache_read_input_tokens") or 0, "cacheWrite": usage.get("cache_creation_input_tokens") or 0,
                "cacheWrite1h": written.get("ephemeral_1h_input_tokens") or 0,
            }
            if prompt:
                data["promptId"] = prompt
            if entry.get("version"):
                data["version"] = str(entry["version"])[:40]
            if path.stem.startswith("agent-"):
                data["agentId"] = path.stem[len("agent-"):]
            events.append({"id": f"usage:{request}", "kind": "usage", "harness": "claude_code", "sessionId": session, "at": entry.get("timestamp") or now_iso(), "data": data})
        offsets[str(path)] = start + whole
        offsets[f"prompt:{path}"] = prompt
    state_file.parent.mkdir(parents=True, exist_ok=True)
    state_file.write_text(json.dumps(offsets), encoding="utf-8")
    return events


def append_outbox(home: Path, events: List[Dict[str, Any]]) -> None:
    path = outbox_path(home)
    # A dashboard unreachable for this long gets the newest events only.
    if path.exists() and path.stat().st_size > OUTBOX_LIMIT:
        path.write_text("", encoding="utf-8")
    with open(path, "a", encoding="utf-8") as f:
        for event in events:
            f.write(json.dumps(event) + "\n")


def post_events(config: Dict[str, Any], events: List[Dict[str, Any]]) -> Tuple[int, Dict[str, Any]]:
    """The dashboard's HTTP status for the batch, or 0 when it cannot be reached, and its answer."""
    request = urllib.request.Request(
        f"{config['dashboard']}/api/v1/hooks",
        data=json.dumps({"events": events}).encode("utf-8"),
        method="POST",
        headers={"content-type": "application/json", "authorization": f"Bearer {config['token']}"},
    )
    try:
        with urllib.request.urlopen(request, timeout=5) as response:
            try:
                answer = json.loads(response.read() or b"{}")
            except ValueError:
                answer = {}
            return response.status, answer if isinstance(answer, dict) else {}
    except urllib.error.HTTPError as err:
        return err.code, {}
    except (urllib.error.URLError, OSError):
        return 0, {}


def flush(home: Path, config: Dict[str, Any], wait: bool = False) -> None:
    """Sends what is waiting, oldest first. One sender at a time: a hook leaves it to the one sending,
    while the detached sender a session's last hook starts (`wait`) queues up behind it, so the
    session's last events never wait for the next session."""
    outbox, lock = outbox_path(home), hook_dir(home) / "outbox.lock"
    with file_lock(hook_dir(home) / "send.lock", wait=wait) as mine:
        if not mine:
            return
        while True:
            with file_lock(lock):
                lines = outbox.read_text(encoding="utf-8").splitlines()[:200] if outbox.exists() else []
            if not lines:
                return
            status, answer = post_events(config, [json.loads(line) for line in lines])
            # Unreachable or failing: the events wait for the next hook. A dashboard that stays this way
            # is shown as stuck (`hook_backlog`).
            if status == 0 or status >= 500:
                return
            with file_lock(lock):
                rest = outbox.read_text(encoding="utf-8").splitlines(keepends=True)[len(lines):]
                outbox.write_text("" if status == 401 else "".join(rest), encoding="utf-8")
            if status == 401:
                raise RuntimeError("the dashboard refused the hook token; it was revoked, or the person disabled. Run the install command again")
            if status != 200:
                note(home, RuntimeError(f"the dashboard refused a batch of {len(lines)} events (HTTP {status}); they were dropped"))
            # It takes what it can of a batch, one event at a time, and says what it could not.
            refused, reduced = answer.get("refused") or 0, answer.get("reduced") or 0
            if refused or reduced:
                note(home, RuntimeError(f"the dashboard refused {refused} of {len(lines)} events and kept {reduced} by their identifiers only; its log says why"))


def event_time(line: str) -> Optional[float]:
    """When an outbox line's event happened, as seconds since the epoch; None if it does not say."""
    try:
        at = json.loads(line).get("at")
        return float(calendar.timegm(time.strptime(at[:19], "%Y-%m-%dT%H:%M:%S"))) if isinstance(at, str) and at.endswith("Z") else None
    except (ValueError, AttributeError):
        return None


def hook_backlog(home: Path, now: Optional[float] = None) -> Dict[str, Any]:
    """What waits to be sent and what last went wrong, for `connect.py status` and `pnpm service status`.

    `stuck`: the oldest event has waited STUCK_AFTER with later ones queued behind it, so the hooks since
    have tried to send it and the dashboard took none. `failing`: the forwarder's latest act, within a
    day, was a problem it noted (hook.log written after the outbox), such as a refused token or events
    the dashboard would not take.
    """
    now = time.time() if now is None else now
    outbox, log = outbox_path(home), hook_dir(home) / "hook.log"
    try:
        lines = [line for line in outbox.read_text(encoding="utf-8").splitlines() if line.strip()]
    except OSError:
        lines = []
    oldest = event_time(lines[0]) if lines else None
    newest = event_time(lines[-1]) if lines else None
    stuck = oldest is not None and newest is not None and now - oldest > STUCK_AFTER and newest - oldest > 60
    try:
        problem = log.read_text(encoding="utf-8").splitlines()[-1]
        noted = log.stat().st_mtime
    except (OSError, IndexError):
        problem, noted = "", 0.0
    written = outbox.stat().st_mtime if outbox.exists() else 0.0
    failing = bool(problem) and noted > written and now - noted < 24 * 60 * 60
    return {"waiting": len(lines), "oldest": oldest, "stuck": stuck, "problem": problem, "failing": failing}


def spawn_flusher(home: Path, wait: bool = True) -> None:
    """Sends in a process of its own, so the hook that asked returns at once. One that does not
    `wait` gives up while another is sending; the events go with that one or with the next hook."""
    subprocess.Popen(
        [sys.executable, str(Path(__file__).resolve()), "hook", "--flush", "wait" if wait else "try", "--home", str(home)],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True, start_new_session=True,
    )


def note(home: Path, err: BaseException) -> None:
    """Keeps the last hundred problems where `connect.py status` can show them."""
    with contextlib.suppress(OSError):
        path = hook_dir(home) / "hook.log"
        lines = path.read_text(encoding="utf-8").splitlines()[-99:] if path.exists() else []
        path.write_text("\n".join(lines + [f"{now_iso()} {type(err).__name__}: {err}"]) + "\n", encoding="utf-8")


def hook_home(args: argparse.Namespace) -> Path:
    """The home directory this copy was installed into: it lives in <home>/.claude/hooks/ or <home>/.cursor/hooks/."""
    script = Path(__file__).resolve()
    if script.parent.name == "hooks" and script.parent.parent.name in (".claude", ".cursor"):
        return script.parent.parent.parent
    return Path(args.home)


def cmd_hook(args: argparse.Namespace) -> int:
    home = hook_home(args)
    cursor = args.harness == "cursor"
    try:
        config = read_json(hook_config_path(home))
        if not config.get("dashboard") or not config.get("token"):
            return 0
        if args.flush:
            flush(home, config, wait=args.flush == "wait")
            return 0
        payload = json.loads(sys.stdin.read() or "{}")
        if not isinstance(payload, dict):
            return 0
        if cursor:
            events = cursor_events(payload)
            if events:
                with file_lock(hook_dir(home) / "outbox.lock"):
                    append_outbox(home, events)
                # Cursor waits for its hooks, so none of them sends in place.
                spawn_flusher(home, wait=payload.get("hook_event_name") in CURSOR_LAST)
            return 0
        # A routed session is the router's to capture. Cursor runs Claude Code's hooks too (its
        # third-party hooks setting, on by default), with payloads of its own: its own hooks report those.
        if not payload.get("session_id") or routed() or "cursor_version" in payload:
            return 0
        events = hook_events(payload)
        with file_lock(hook_dir(home) / "outbox.lock"):
            events += usage_events(home, payload)
            if events:
                append_outbox(home, events)
        background = next((bg for event, _, bg in CLAUDE_HOOKS if event == payload.get("hook_event_name")), True)
        if background:
            flush(home, config)
        else:
            spawn_flusher(home)
    except Exception as err:  # noqa: BLE001 - a hook must never fail the agent
        note(home, err)
    finally:
        if cursor and not args.flush:
            # Cursor reads a hook's output as JSON. An empty answer allows, blocks and adds nothing.
            with contextlib.suppress(OSError):
                print("{}", flush=True)
    return 0


# -- the commands --------------------------------------------------------------------------------


def state_path(home: Path) -> Path:
    return home / ".ambient-work" / "connect.json"


def save_state(home: Path, state: Dict[str, Any], dry_run: bool) -> None:
    if dry_run:
        return
    path = state_path(home)
    if state:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")
    elif path.exists():
        path.unlink()


def say(text: str = "") -> None:
    print(text, flush=True)


def cmd_connect(args: argparse.Namespace) -> int:
    home = Path(args.home)
    state = read_json(state_path(home))
    agents = [a for a in detect(home) if a.installed]
    if not agents:
        say("None of Claude Code, Codex, OpenCode and Cursor is installed on this machine. Nothing was changed.")
        return 1
    if not args.hooks_only and any(a.key != "cursor" for a in agents):
        try:
            call("GET", f"{args.router}/health/liveliness", timeout=8)
        except RuntimeError as err:
            say(f"The router does not answer ({err}). Nothing was changed.")
            return 1

    connected: List[Agent] = []
    for agent in agents:
        try:
            if agent.key == "cursor":
                # Whichever way Claude Code goes: Cursor's requests never pass through the router.
                notes = connect_cursor_hooks(agent, state, args.dry_run)
                connected.append(agent)
                say(f"{agent.label}: {'; '.join(notes)}")
                continue
            if agent.key == "opencode":
                if not args.router:
                    raise Skip("it goes through the router, so this needs --router")
                notes = connect_opencode(agent, args.router, args.key, state, args.dry_run)
                connected.append(agent)
                say(f"{agent.label}: {'; '.join(notes)}")
                continue
            if agent.login.kind == "none":
                raise Skip(f"not signed in. Sign in to {agent.label} and run this again")
            if agent.login.kind == "api-key":
                raise Skip("signed in with an API key. Those need a personal router key from an admin; this command sets up plan sign-ins only for now")
            if args.hooks_only and agent.key == "codex":
                raise Skip("capturing Codex through its hooks is not built yet. Run this without --hooks-only to send it through the router")
            if args.hooks_only:
                notes = connect_claude_hooks(agent, state, args.dry_run)
            else:
                notes = CONNECT[agent.key](agent, args.router, args.token, state, args.dry_run)
            connected.append(agent)
            say(f"{agent.label}: {'; '.join(notes)}")
        except Skip as why:
            say(f"{agent.label}: skipped, {why}")
    save_state(home, state, args.dry_run)
    if not args.dry_run:
        tidy_hook_files(home)
    if not connected:
        return 1
    if args.dry_run:
        say("Dry run: nothing was written and the dashboard was not told.")
        return 0

    hooked_agents = [a for a in connected if a.key == "cursor" or (args.hooks_only and a.key == "claude")]
    if not hooked_agents and not any(a.login.kind == "plan" for a in connected):
        # Only OpenCode: its key already says whose its work is.
        say("Restart any open OpenCode sessions so they pick up the change.")
        return 0
    payload = enrollment(connected, args.email, hooks=bool(hooked_agents))
    if not payload:
        say("Connected, but no email was found on the sign-in. Run again with --email you@example.com so your work shows under your name.")
        return 1
    if hooked_agents:
        # The dashboard issues this machine a hook token of its own, named after it.
        payload["hooks"] = {"machine": socket.gethostname()[:100] or "this machine"}
    try:
        who = call("POST", f"{args.dashboard}/api/v1/enroll", args.token, payload)
    except RuntimeError as err:
        say(f"Connected, but the dashboard could not register you: {err}")
        return 1
    earlier = f" {who['calls']} earlier calls are now yours." if who.get("calls") else ""
    say(f"Registered as {who.get('email')}{' (new to the org)' if who.get('created') else ''}.{earlier}")

    plans = [a for a in connected if a.login.kind == "plan" and a not in hooked_agents]
    if hooked_agents:
        if not who.get("hookToken"):
            say("The dashboard issued no hook token, so the hooks have nothing to send with. It may be older than this command.")
            return 1
        write_hook_config(home, args.dashboard, str(who["hookToken"]))
        say(f"Start a {' or '.join(a.label for a in hooked_agents)} session, or restart an open one: it shows up on your board a few seconds after your first prompt.")
    if plans and args.wait:
        say(f"Waiting up to {args.wait}s for your first request. Start a session in {plans[0].label} now.")
        before = {a.key: status_of(args.dashboard, args.token, a.login).get("calls", 0) for a in plans}
        deadline = time.time() + args.wait
        seen = None
        while time.time() < deadline and not seen:
            time.sleep(3)
            seen = next((a for a in plans if status_of(args.dashboard, args.token, a.login).get("calls", 0) > before[a.key]), None)
        say(f"{seen.label} is connected: the router has your request." if seen else "Nothing arrived yet. Your sessions will show up once you start one; restart any that were already open.")
    elif plans or any(a.key == "opencode" for a in connected):
        say("Restart any open sessions so they pick up the change.")
    if who.get("board"):
        say(f"Your board: {who['board']}")
    return 0


def cmd_status(args: argparse.Namespace) -> int:
    home = Path(args.home)
    for agent in detect(home):
        if not agent.installed:
            say(f"{agent.label}: not installed")
            continue
        text = agent.config.read_text(encoding="utf-8") if agent.config.exists() else ""
        pointed = agent.key != "cursor" and (args.router in text if args.router else (MARK in text or "ANTHROPIC_BASE_URL" in text or (agent.key == "opencode" and plugin_path(agent).exists())))
        hooked = agent.key in ("claude", "cursor") and HOOK_SCRIPT in text
        signed = {
            "plan": "signed in with a plan", "api-key": "signed in with an API key", "router-key": "runs on a personal router key", "none": "not signed in",
            "cursor": f"signed in as {agent.login.email}" if agent.login.email else "no sign-in found",
        }[agent.login.kind]
        line = f"{agent.label}: {'captured through its hooks' if hooked else 'points at the router' if pointed else 'not connected'}; {signed}"
        backlog = hook_backlog(home) if hooked else None
        if backlog and backlog["stuck"]:
            since = time.strftime("%b %d %H:%M", time.localtime(backlog["oldest"]))
            line += f"; STUCK: {backlog['waiting']} events waiting since {since}, the dashboard is not taking them"
        elif backlog and backlog["waiting"]:
            line += f"; {backlog['waiting']} events waiting for the next hook to send them"
        if backlog and backlog["problem"]:
            line += f"; {'HOOKS FAILING' if backlog['failing'] else 'last hook problem'}: {backlog['problem']}"
        if agent.login.kind == "plan" and args.dashboard and args.token:
            try:
                seen = status_of(args.dashboard, args.token, agent.login)
                line += f"; {'registered as ' + str(seen.get('email')) if seen.get('enrolled') else 'not registered'}; {seen.get('calls', 0)} requests seen"
            except RuntimeError as err:
                line += f"; dashboard: {err}"
        say(line)
    return 0


def cmd_disconnect(args: argparse.Namespace) -> int:
    home = Path(args.home)
    state = read_json(state_path(home))
    done: List[str] = []
    for agent in detect(home):
        done += DISCONNECT[agent.key](agent, state, args.dry_run)
    save_state(home, state, args.dry_run)
    if not args.dry_run:
        tidy_hook_files(home)
    say("\n".join(done) if done else "Nothing to undo.")
    return 0


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(prog="connect.py", description="Connects the coding agents on this machine to Ambiently.")
    parser.add_argument("command", nargs="?", default="connect", choices=["connect", "status", "disconnect", "hook"])
    parser.add_argument("--router", default=os.environ.get("AMBIENT_ROUTER_URL", ""), help="where the agents send their requests")
    parser.add_argument("--dashboard", default=os.environ.get("AMBIENT_DASHBOARD_URL", ""), help="where your board is")
    parser.add_argument("--token", default=os.environ.get("AMBIENT_ENROLLMENT_TOKEN", ""), help="your org's enrollment token")
    parser.add_argument("--email", default="", help="your work email, if it differs from the one you sign in to the agent with")
    parser.add_argument("--wait", type=int, default=0, metavar="SECONDS", help="wait this long for a first request, to confirm it works")
    parser.add_argument("--dry-run", action="store_true", help="show what would change and change nothing")
    parser.add_argument("--key", default=os.environ.get("AMBIENT_ROUTER_KEY", ""), help="your personal router key (awk_...), for OpenCode; make one on the Setup page")
    parser.add_argument("--hooks-only", action="store_true", help="leave Claude Code talking to Anthropic directly, so Remote Control works, and capture it through its hooks")
    parser.add_argument("--harness", default="claude_code", choices=["claude_code", "cursor"], help=argparse.SUPPRESS)
    parser.add_argument("--flush", nargs="?", const="wait", choices=["wait", "try"], help=argparse.SUPPRESS)
    parser.add_argument("--home", default=str(Path.home()), help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    args.router = args.router.rstrip("/")
    args.dashboard = args.dashboard.rstrip("/")
    if args.command == "connect" and not (args.dashboard and args.token and (args.router or args.hooks_only)):
        parser.error("connect needs --router, --dashboard and --token (--router may be left out with --hooks-only)")
    return {"connect": cmd_connect, "status": cmd_status, "disconnect": cmd_disconnect, "hook": cmd_hook}[args.command](args)


if __name__ == "__main__":
    sys.exit(main())
