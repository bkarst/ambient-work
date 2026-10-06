#!/usr/bin/env python3
"""Connects the coding agents on this machine to Ambient Work.

    connect.py --router URL --dashboard URL --token TOKEN     connect, then tell the dashboard who you are
    connect.py status --router URL --dashboard URL --token TOKEN
    connect.py disconnect                                      undo every change this made

It finds Claude Code and Codex, points each at the router, and registers the account each is signed
in to, so your work shows up under your name with nothing for an admin to do. It needs Python 3.8
or later and nothing else.

What it reads: which account each agent is signed in to (an ID and your email). It never reads or
sends a password, an API key or a login token. What it writes: `~/.claude/settings.json` and
`~/.codex/config.toml`, each backed up first, and its own notes in `~/.ambient-work/`.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import shutil
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional

HEADER = "x-litellm-api-key"
BEGIN = "# >>> ambient-work (managed by the Ambient Work install command; `connect.py disconnect` removes it)"
END = "# <<< ambient-work"
KEPT = "# ambient-work kept: "
CLAUDE_ENV = ("ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS", "ENABLE_TOOL_SEARCH")


class Skip(Exception):
    """This agent cannot be connected as it stands; the message says why and what to do."""


@dataclass
class Login:
    """How an agent is signed in. `plan` is a subscription sign-in; an API key needs a personal router key."""

    kind: str  # "plan" | "api-key" | "none"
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


def detect(home: Path) -> List[Agent]:
    return [detect_claude(home), detect_codex(home)]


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


def connect_claude(agent: Agent, router: str, token: str, state: Dict[str, Any], dry_run: bool) -> List[str]:
    settings = read_json(agent.config) if agent.config.exists() else {}
    if agent.config.exists() and not settings and agent.config.read_text(encoding="utf-8").strip() not in ("", "{}"):
        raise Skip(f"{agent.config} is not valid JSON; fix it and run this again")
    env = settings.get("env") if isinstance(settings.get("env"), dict) else {}
    # Any of these replaces the plan login, and the work would then be billed to whoever owns that key.
    blockers = [name for name in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN") if env.get(name) or os.environ.get(name)]
    if settings.get("apiKeyHelper"):
        blockers.append("apiKeyHelper")
    if blockers:
        raise Skip(f"{', '.join(blockers)} is set, which replaces your plan sign-in. Remove it, or ask an admin for a personal router key")

    wanted = {"ANTHROPIC_BASE_URL": router, "ANTHROPIC_CUSTOM_HEADERS": merge_headers(str(env.get("ANTHROPIC_CUSTOM_HEADERS") or ""), token), "ENABLE_TOOL_SEARCH": "true"}
    if all(env.get(k) == v for k, v in wanted.items()):
        return ["already connected"]
    # What was there before, kept once, so that disconnect puts it back.
    state.setdefault("claude", {name: env.get(name) for name in CLAUDE_ENV})
    settings["env"] = {**env, **wanted}
    write_text(agent.config, json.dumps(settings, indent=2) + "\n", dry_run)
    return [f"{'would write' if dry_run else 'wrote'} {agent.config}", "tool search is on, so each request stays the size it is without the router"]


def disconnect_claude(agent: Agent, state: Dict[str, Any], dry_run: bool) -> List[str]:
    before = state.pop("claude", None)
    if before is None or not agent.config.exists():
        return []
    settings = read_json(agent.config)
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
    write_text(agent.config, json.dumps(settings, indent=2) + "\n", dry_run)
    return [f"restored {agent.config}"]


def strip_managed(text: str) -> str:
    """The config without the blocks this command wrote, and with what it set aside put back."""
    out: List[str] = []
    inside = False
    for line in text.split("\n"):
        if line.startswith("# >>> ambient-work"):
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
        'name = "Ambient Work"',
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


CONNECT = {"claude": connect_claude, "codex": connect_codex}
DISCONNECT = {"claude": disconnect_claude, "codex": disconnect_codex}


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


def enrollment(agents: List[Agent], email: str) -> Optional[Dict[str, Any]]:
    """What to tell the dashboard: the accounts the agents are signed in to, and whose they are."""
    plans = [a.login for a in agents if a.login.kind == "plan"]
    address = email or next((p.email for p in plans if p.email), "")
    if not plans or not address:
        return None
    name = next((p.name for p in plans if p.name), "")
    return {"email": address, **({"name": name} if name else {}), "accounts": [{"provider": p.provider, "accountId": p.account_id} for p in plans]}


def status_of(dashboard: str, token: str, login: Login) -> Dict[str, Any]:
    query = urllib.parse.urlencode({"provider": login.provider, "accountId": login.account_id})
    return call("GET", f"{dashboard}/api/v1/enroll?{query}", token)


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
    try:
        call("GET", f"{args.router}/health/liveliness", timeout=8)
    except RuntimeError as err:
        say(f"The router does not answer ({err}). Nothing was changed.")
        return 1

    agents = [a for a in detect(home) if a.installed]
    if not agents:
        say("Neither Claude Code nor Codex is installed on this machine. Nothing was changed.")
        return 1
    connected: List[Agent] = []
    for agent in agents:
        try:
            if agent.login.kind == "none":
                raise Skip(f"not signed in. Sign in to {agent.label} and run this again")
            if agent.login.kind == "api-key":
                raise Skip("signed in with an API key. Those need a personal router key from an admin; this command sets up plan sign-ins only for now")
            notes = CONNECT[agent.key](agent, args.router, args.token, state, args.dry_run)
            connected.append(agent)
            say(f"{agent.label}: {'; '.join(notes)}")
        except Skip as why:
            say(f"{agent.label}: skipped, {why}")
    save_state(home, state, args.dry_run)
    if not connected:
        return 1
    if args.dry_run:
        say("Dry run: nothing was written and the dashboard was not told.")
        return 0

    payload = enrollment(connected, args.email)
    if not payload:
        say("Connected, but no email was found on the sign-in. Run again with --email you@example.com so your work shows under your name.")
        return 1
    try:
        who = call("POST", f"{args.dashboard}/api/v1/enroll", args.token, payload)
    except RuntimeError as err:
        say(f"Connected, but the dashboard could not register you: {err}")
        return 1
    earlier = f" {who['calls']} earlier calls are now yours." if who.get("calls") else ""
    say(f"Registered as {who.get('email')}{' (new to the org)' if who.get('created') else ''}.{earlier}")

    if args.wait:
        say(f"Waiting up to {args.wait}s for your first request. Start a session in {connected[0].label} now.")
        before = {a.key: status_of(args.dashboard, args.token, a.login).get("calls", 0) for a in connected}
        deadline = time.time() + args.wait
        seen = None
        while time.time() < deadline and not seen:
            time.sleep(3)
            seen = next((a for a in connected if status_of(args.dashboard, args.token, a.login).get("calls", 0) > before[a.key]), None)
        say(f"{seen.label} is connected: the router has your request." if seen else "Nothing arrived yet. Your sessions will show up once you start one; restart any that were already open.")
    else:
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
        pointed = args.router in text if args.router else (BEGIN in text or "ANTHROPIC_BASE_URL" in text)
        signed = {"plan": "signed in with a plan", "api-key": "signed in with an API key", "none": "not signed in"}[agent.login.kind]
        line = f"{agent.label}: {'points at the router' if pointed else 'not connected'}; {signed}"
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
    say("\n".join(done) if done else "Nothing to undo.")
    return 0


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(prog="connect.py", description="Connects the coding agents on this machine to Ambient Work.")
    parser.add_argument("command", nargs="?", default="connect", choices=["connect", "status", "disconnect"])
    parser.add_argument("--router", default=os.environ.get("AMBIENT_ROUTER_URL", ""), help="where the agents send their requests")
    parser.add_argument("--dashboard", default=os.environ.get("AMBIENT_DASHBOARD_URL", ""), help="where your board is")
    parser.add_argument("--token", default=os.environ.get("AMBIENT_ENROLLMENT_TOKEN", ""), help="your org's enrollment token")
    parser.add_argument("--email", default="", help="your work email, if it differs from the one you sign in to the agent with")
    parser.add_argument("--wait", type=int, default=0, metavar="SECONDS", help="wait this long for a first request, to confirm it works")
    parser.add_argument("--dry-run", action="store_true", help="show what would change and change nothing")
    parser.add_argument("--home", default=str(Path.home()), help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    args.router = args.router.rstrip("/")
    args.dashboard = args.dashboard.rstrip("/")
    if args.command == "connect" and not (args.router and args.dashboard and args.token):
        parser.error("connect needs --router, --dashboard and --token")
    return {"connect": cmd_connect, "status": cmd_status, "disconnect": cmd_disconnect}[args.command](args)


if __name__ == "__main__":
    sys.exit(main())
