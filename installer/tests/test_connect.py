"""The install command, run against a made-up home directory and a stand-in dashboard.

    python3 -m unittest discover installer/tests
"""

import base64
import calendar
import contextlib
import io
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import connect  # noqa: E402

TOKEN = "enroll-token-for-tests"
HOOK_TOKEN = "awh_hook-token-for-tests"
ROUTER_KEY = "awk_router-key-for-tests"
CODEX_BEFORE = 'model = "gpt-6-astra"\nmodel_provider = "openai"\nmodel_reasoning_effort = "medium"\n\n[projects."/Users/dev/app"]\ntrust_level = "trusted"\n\n[tui]\ntheme = "dark"\n'


def jwt(claims: dict) -> str:
    part = lambda value: base64.urlsafe_b64encode(json.dumps(value).encode()).decode().rstrip("=")  # noqa: E731
    return f"{part({'alg': 'none'})}.{part(claims)}.signature"


class Dashboard(BaseHTTPRequestHandler):
    """Answers as the proxy's health check and the dashboard's enrollment endpoint would."""

    seen: list = []
    calls = 0
    # Hook batches received, and the status the hook endpoint answers with.
    batches: list = []
    # The keys the router was asked to take.
    router_keys: list = []
    hooks_status = 200
    # Added to the hook endpoint's answer: what it could not take of a batch.
    hooks_answer: dict = {}

    def log_message(self, *args):
        pass

    def _send(self, status: int, body: dict) -> None:
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):  # noqa: N802
        if self.path.startswith("/health"):
            return self._send(200, {})
        if self.path == "/v1/models":
            # As the router answers: only a key it takes may list models.
            Dashboard.router_keys.append(self.headers.get("authorization"))
            return self._send(200, {"data": []}) if self.headers.get("authorization") == f"Bearer {ROUTER_KEY}" else self._send(401, {"error": "unknown, revoked or unverifiable router key"})
        if self.headers.get("authorization") != f"Bearer {TOKEN}":
            return self._send(401, {"error": "The enrollment token is missing or wrong"})
        Dashboard.calls += 1
        return self._send(200, {"enrolled": True, "email": "dev@example.com", "calls": Dashboard.calls})

    def do_POST(self):  # noqa: N802
        body = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)))
        if self.path == "/api/v1/hooks":
            if self.headers.get("authorization") != f"Bearer {HOOK_TOKEN}":
                return self._send(401, {"error": "The hook token is missing, revoked or wrong"})
            if Dashboard.hooks_status != 200:
                return self._send(Dashboard.hooks_status, {"error": "down"})
            Dashboard.batches.append(body["events"])
            return self._send(200, {"received": len(body["events"]), "accepted": len(body["events"]), "refused": 0, "reduced": 0, **Dashboard.hooks_answer})
        if self.headers.get("authorization") != f"Bearer {TOKEN}":
            return self._send(401, {"error": "The enrollment token is missing or wrong"})
        Dashboard.seen.append(body)
        hook = {"hookToken": HOOK_TOKEN} if "hooks" in body else {}
        return self._send(200, {"email": body["email"], "created": True, "calls": 3, "board": "http://dash/board", **hook})


class ConnectTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = HTTPServer(("127.0.0.1", 0), Dashboard)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.url = f"http://127.0.0.1:{cls.server.server_address[1]}"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()

    def setUp(self):
        Dashboard.seen = []
        Dashboard.calls = 0
        Dashboard.batches = []
        Dashboard.hooks_status = 200
        Dashboard.router_keys = []
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        # Whether OpenCode is on this machine is decided by each test, not by the machine running them.
        self.which = mock.patch.object(connect.shutil, "which", lambda name: None)
        self.which.start()
        self.addCleanup(self.which.stop)
        # Claude Code on a plan, with settings of its own already in place.
        (self.home / ".claude").mkdir()
        (self.home / ".claude.json").write_text(json.dumps({"oauthAccount": {"accountUuid": "acct-claude-1", "emailAddress": "dev@example.com", "displayName": "Dev"}}))
        (self.home / ".claude" / "settings.json").write_text(json.dumps({"model": "opus", "env": {"FOO": "bar", "ANTHROPIC_CUSTOM_HEADERS": "x-team: web"}}, indent=2) + "\n")
        # Codex signed in with ChatGPT, with a config of its own.
        (self.home / ".codex").mkdir()
        (self.home / ".codex" / "auth.json").write_text(json.dumps({"OPENAI_API_KEY": None, "tokens": {"account_id": "acct-chatgpt-1", "id_token": jwt({"email": "dev@example.com", "name": "Dev Eloper"})}}))
        (self.home / ".codex" / "config.toml").write_text(CODEX_BEFORE)

    def tearDown(self):
        self.tmp.cleanup()

    def run_cli(self, *argv: str):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = connect.main([*argv, "--home", str(self.home)])
        return code, out.getvalue()

    def connect(self, *extra: str):
        return self.run_cli("--router", self.url, "--dashboard", self.url, "--token", TOKEN, *extra)

    def test_connects_both_agents_and_registers_their_accounts(self):
        code, out = self.connect()
        self.assertEqual(code, 0, out)
        settings = json.loads((self.home / ".claude" / "settings.json").read_text())
        self.assertEqual(settings["model"], "opus")
        self.assertEqual(settings["env"], {"FOO": "bar", "ANTHROPIC_BASE_URL": self.url, "ANTHROPIC_CUSTOM_HEADERS": f"x-team: web\nx-litellm-api-key: Bearer {TOKEN}", "ENABLE_TOOL_SEARCH": "true"})
        toml = (self.home / ".codex" / "config.toml").read_text()
        lines = toml.split("\n")
        first_table = next(i for i, line in enumerate(lines) if line.startswith("["))
        # The provider is chosen before any table, and the user's own choice is set aside, not lost.
        self.assertIn('model_provider = "ambient"', lines[:first_table])
        self.assertIn('# ambient-work kept: model_provider = "openai"', lines[:first_table])
        self.assertEqual(sum(1 for line in lines[:first_table] if line.startswith("model_provider")), 1)
        self.assertIn(f'base_url = "{self.url}/codex"', toml)
        self.assertIn(f'http_headers = {{ "x-litellm-api-key" = "Bearer {TOKEN}" }}', toml)
        self.assertIn('[projects."/Users/dev/app"]', toml)
        # The dashboard is told the accounts and the email, and nothing that could sign anyone in.
        self.assertEqual(Dashboard.seen, [{"email": "dev@example.com", "name": "Dev", "accounts": [{"provider": "anthropic", "accountId": "acct-claude-1"}, {"provider": "openai", "accountId": "acct-chatgpt-1"}]}])
        self.assertIn("Registered as dev@example.com (new to the org). 3 earlier calls are now yours.", out)
        self.assertIn("Your board: http://dash/board", out)

    def test_running_it_twice_changes_nothing_more(self):
        self.connect()
        first = [(self.home / ".claude" / "settings.json").read_text(), (self.home / ".codex" / "config.toml").read_text()]
        code, out = self.connect()
        self.assertEqual(code, 0)
        self.assertEqual(out.count("already connected"), 2)
        self.assertEqual(first, [(self.home / ".claude" / "settings.json").read_text(), (self.home / ".codex" / "config.toml").read_text()])

    def test_disconnect_puts_everything_back(self):
        before = (self.home / ".claude" / "settings.json").read_text()
        self.connect()
        code, out = self.run_cli("disconnect")
        self.assertEqual(code, 0)
        self.assertEqual(json.loads((self.home / ".claude" / "settings.json").read_text()), json.loads(before))
        self.assertEqual((self.home / ".codex" / "config.toml").read_text(), CODEX_BEFORE)
        self.assertFalse((self.home / ".ambient-work" / "connect.json").exists())
        self.assertEqual(self.run_cli("disconnect")[1].strip(), "Nothing to undo.")

    def test_keeps_one_backup_of_what_was_there_first(self):
        self.connect()
        self.connect("--token", TOKEN)
        self.assertEqual((self.home / ".codex" / "config.toml.before-ambient-work").read_text(), CODEX_BEFORE)

    def test_dry_run_writes_nothing_and_tells_nobody(self):
        before = (self.home / ".codex" / "config.toml").read_text()
        code, out = self.connect("--dry-run")
        self.assertEqual(code, 0)
        self.assertEqual((self.home / ".codex" / "config.toml").read_text(), before)
        self.assertFalse((self.home / ".ambient-work").exists())
        self.assertEqual(Dashboard.seen, [])
        self.assertIn("Dry run", out)

    def test_leaves_claude_code_alone_when_something_would_replace_the_plan_sign_in(self):
        path = self.home / ".claude" / "settings.json"
        path.write_text(json.dumps({"apiKeyHelper": "/usr/local/bin/key"}))
        code, out = self.connect()
        self.assertEqual(code, 0)
        self.assertIn("Claude Code: skipped, apiKeyHelper is set, which replaces your plan sign-in", out)
        self.assertEqual(json.loads(path.read_text()), {"apiKeyHelper": "/usr/local/bin/key"})
        # Codex still went through, and only its account is registered.
        self.assertEqual([a["provider"] for a in Dashboard.seen[0]["accounts"]], ["openai"])

    def test_an_api_key_sign_in_is_not_touched(self):
        (self.home / ".codex" / "auth.json").write_text(json.dumps({"OPENAI_API_KEY": "placeholder", "tokens": None}))
        _, out = self.connect()
        self.assertIn("Codex: skipped, signed in with an API key", out)
        self.assertEqual((self.home / ".codex" / "config.toml").read_text(), CODEX_BEFORE)

    def test_does_nothing_when_the_router_does_not_answer(self):
        code, out = self.run_cli("--router", "http://127.0.0.1:9", "--dashboard", self.url, "--token", TOKEN)
        self.assertEqual(code, 1)
        self.assertIn("Nothing was changed", out)
        self.assertEqual((self.home / ".codex" / "config.toml").read_text(), CODEX_BEFORE)

    def test_a_wrong_token_is_reported_after_connecting(self):
        code, out = self.run_cli("--router", self.url, "--dashboard", self.url, "--token", "wrong")
        self.assertEqual(code, 1)
        self.assertIn("the dashboard could not register you: The enrollment token is missing or wrong", out)

    def test_waits_for_a_first_request(self):
        code, out = self.connect("--wait", "8")
        self.assertEqual(code, 0)
        self.assertIn("is connected: the router has your request.", out)

    def test_status_says_where_each_agent_stands(self):
        self.assertIn("Claude Code: not connected; signed in with a plan", self.run_cli("status")[1])
        self.connect()
        _, out = self.run_cli("status", "--router", self.url, "--dashboard", self.url, "--token", TOKEN)
        self.assertIn("Claude Code: points at the router; signed in with a plan; registered as dev@example.com", out)
        self.assertIn("Codex: points at the router", out)

    def test_refuses_a_provider_table_it_did_not_write(self):
        (self.home / ".codex" / "config.toml").write_text('[model_providers.ambient]\nname = "mine"\n')
        _, out = self.connect()
        self.assertIn("Codex: skipped, ~/.codex/config.toml already has a [model_providers.ambient] table", out)


    # -- Remote Control: Claude Code captured through its hooks ------------------------------------

    def hooks_only(self, *extra: str):
        return self.run_cli("--dashboard", self.url, "--token", TOKEN, "--hooks-only", *extra)

    def test_hooks_only_leaves_claude_code_on_anthropic_and_installs_its_hooks(self):
        code, out = self.hooks_only()
        self.assertEqual(code, 0, out)
        settings = json.loads((self.home / ".claude" / "settings.json").read_text())
        # Nothing points it at the router, so Remote Control stays available.
        self.assertEqual(settings["env"], {"FOO": "bar", "ANTHROPIC_CUSTOM_HEADERS": "x-team: web"})
        script = self.home / ".claude" / "hooks" / "ambient-work.py"
        self.assertEqual(script.read_bytes(), Path(connect.__file__).read_bytes())
        events = {event: groups[0] for event, groups in settings["hooks"].items()}
        self.assertEqual(sorted(events), ["PostToolUse", "PostToolUseFailure", "SessionEnd", "SessionStart", "Stop", "UserPromptSubmit"])
        self.assertEqual(events["PostToolUse"]["matcher"], "Bash|Edit|Write|MultiEdit|NotebookEdit")
        command = events["SessionStart"]["hooks"][0]
        self.assertEqual(command, {"type": "command", "command": f'python3 "{script}" hook', "timeout": 10, "async": True})
        # The prompt's runs in the foreground so it is queued ahead of its turn, and the two that fire
        # as a session stops do too, or Claude Code exits without them.
        for event in ("UserPromptSubmit", "Stop", "SessionEnd"):
            self.assertNotIn("async", events[event]["hooks"][0], event)
        config = self.home / ".ambient-work" / "hooks.json"
        self.assertEqual(json.loads(config.read_text()), {"dashboard": self.url, "token": HOOK_TOKEN})
        self.assertEqual(config.stat().st_mode & 0o777, 0o600)
        # The dashboard is asked for this machine's hook token; Codex is left as it is for now.
        self.assertEqual(Dashboard.seen[0]["hooks"], {"machine": connect.socket.gethostname()[:100] or "this machine"})
        self.assertEqual([a["provider"] for a in Dashboard.seen[0]["accounts"]], ["anthropic"])
        self.assertIn("Codex: skipped, capturing Codex through its hooks is not built yet", out)
        self.assertEqual((self.home / ".codex" / "config.toml").read_text(), CODEX_BEFORE)
        self.assertEqual(self.hooks_only()[1].count("already connected through hooks"), 1)
        self.assertIn("Claude Code: captured through its hooks", self.run_cli("status")[1])
        # Events the dashboard has stopped taking say so loudly.
        stale = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(time.time() - 3600))
        connect.outbox_path(self.home).write_text(json.dumps({"id": "e-1", "at": stale}) + "\n" + json.dumps({"id": "e-2", "at": connect.now_iso()}) + "\n")
        self.assertIn("STUCK: 2 events waiting since", self.run_cli("status")[1])

    def test_switching_between_the_router_and_hooks_undoes_the_other(self):
        before = json.loads((self.home / ".claude" / "settings.json").read_text())
        self.connect()
        self.hooks_only()
        settings = json.loads((self.home / ".claude" / "settings.json").read_text())
        self.assertNotIn("ANTHROPIC_BASE_URL", settings["env"])
        self.assertEqual(settings["env"]["ANTHROPIC_CUSTOM_HEADERS"], "x-team: web")
        self.connect()
        settings = json.loads((self.home / ".claude" / "settings.json").read_text())
        self.assertNotIn("hooks", settings)
        self.assertEqual(settings["env"]["ANTHROPIC_BASE_URL"], self.url)
        self.assertFalse((self.home / ".claude" / "hooks" / "ambient-work.py").exists())
        self.assertFalse((self.home / ".ambient-work" / "hooks.json").exists())
        self.hooks_only()
        self.run_cli("disconnect")
        self.assertEqual(json.loads((self.home / ".claude" / "settings.json").read_text()), before)

    def test_hooks_of_your_own_are_kept(self):
        mine = {"Notification": [{"matcher": "idle_prompt", "hooks": [{"type": "command", "command": "afplay Glass.aiff"}]}], "Stop": [{"hooks": [{"type": "command", "command": "say done"}]}]}
        path = self.home / ".claude" / "settings.json"
        path.write_text(json.dumps({"hooks": mine}))
        self.hooks_only()
        hooks = json.loads(path.read_text())["hooks"]
        self.assertEqual(hooks["Notification"], mine["Notification"])
        self.assertEqual(hooks["Stop"][0], mine["Stop"][0])
        self.assertEqual(len(hooks["Stop"]), 2)
        self.run_cli("disconnect")
        self.assertEqual(json.loads(path.read_text()), {"hooks": mine})

    def test_refuses_hooks_only_while_something_else_points_claude_code_elsewhere(self):
        path = self.home / ".claude" / "settings.json"
        path.write_text(json.dumps({"env": {"ANTHROPIC_BASE_URL": "https://gateway.example.com"}}))
        code, out = self.hooks_only()
        self.assertEqual(code, 1)
        self.assertIn("ANTHROPIC_BASE_URL is set", out)
        self.assertEqual(json.loads(path.read_text()), {"env": {"ANTHROPIC_BASE_URL": "https://gateway.example.com"}})

    def test_repository_names_come_from_any_form_of_remote_and_never_keep_credentials(self):
        for remote in ("git@github.com:acme/hook-demo.git", "https://github.com/acme/hook-demo", "https://dev:t0ken@github.com/acme/hook-demo.git", "ssh://git@gitlab.example.com:2222/acme/hook-demo.git"):
            self.assertEqual(connect.repo_name(remote), "acme/hook-demo", remote)
        self.assertEqual(connect.repo_name(""), "")
        self.assertEqual(connect.repo_name("/srv/git/solo"), "")
        self.assertEqual(connect.repo_name("file:///srv/git/acme/solo.git"), "")


    # -- OpenCode: the org's provider keys, a personal router key ---------------------------------

    def opencode(self, config=None) -> Path:
        directory = self.home / ".config" / "opencode"
        directory.mkdir(parents=True, exist_ok=True)
        if config is not None:
            (directory / "opencode.json").write_text(json.dumps(config, indent=2) + "\n")
        return directory / "opencode.json"

    def test_opencode_goes_through_the_router_on_a_personal_key_over_messages_and_responses(self):
        mine = {"theme": "tokyonight", "provider": {"anthropic": {"models": {"claude-x": {}}}, "local": {"npm": "@ai-sdk/openai-compatible", "options": {"baseURL": f"{self.url}/v1"}}}}
        path = self.opencode(mine)
        code, out = self.connect("--key", ROUTER_KEY)
        self.assertEqual(code, 0, out)
        config = json.loads(path.read_text())
        self.assertEqual(config["theme"], "tokyonight")
        # Its own providers keep what they had, and reach the router with the key.
        self.assertEqual(config["provider"]["anthropic"], {"models": {"claude-x": {}}, "options": {"baseURL": f"{self.url}/v1", "apiKey": ROUTER_KEY}})
        self.assertEqual(config["provider"]["openai"], {"options": {"baseURL": f"{self.url}/v1", "apiKey": ROUTER_KEY}})
        self.assertIn("OpenCode: wrote", out)
        self.assertIn("anthropic over Messages and openai over Responses", out)
        self.assertIn("provider local reaches the router over Chat Completions", out)
        plugin = (path.parent / "plugins" / "ambient-work.js").read_text()
        self.assertIn(f"const ROUTER = {json.dumps(self.url)}", plugin)
        self.assertIn('"x-ambient-work-exit-codes"', plugin)
        # The key was checked with the router before anything was written.
        self.assertIn(f"Bearer {ROUTER_KEY}", Dashboard.router_keys)
        self.assertIn("OpenCode: already connected", self.connect("--key", ROUTER_KEY)[1])
        self.assertIn("OpenCode: points at the router; runs on a personal router key", self.run_cli("status")[1])

    def test_opencode_without_a_key_is_left_alone_and_the_others_still_connect(self):
        path = self.opencode({"theme": "x"})
        code, out = self.connect()
        self.assertEqual(code, 0)
        self.assertIn("OpenCode: skipped, it runs on the org's provider keys, so it needs a router key of your own", out)
        self.assertEqual(json.loads(path.read_text()), {"theme": "x"})
        self.assertIn("Registered as dev@example.com", out)

    def test_a_key_the_router_refuses_changes_nothing(self):
        path = self.opencode({"theme": "x"})
        _, out = self.connect("--key", "awk_revoked")
        self.assertIn("OpenCode: skipped, the router refused the key", out)
        self.assertEqual(json.loads(path.read_text()), {"theme": "x"})
        self.assertFalse((path.parent / "plugins").exists())

    def test_disconnect_puts_opencode_back(self):
        mine = {"provider": {"anthropic": {"models": {"claude-x": {}}}}}
        path = self.opencode(mine)
        self.connect("--key", ROUTER_KEY)
        self.run_cli("disconnect")
        self.assertEqual(json.loads(path.read_text()), mine)
        self.assertFalse((path.parent / "plugins" / "ambient-work.js").exists())

    def test_opencode_config_with_comments_is_not_edited(self):
        directory = self.opencode().parent
        (directory / "opencode.jsonc").write_text('{\n  // mine\n  "theme": "x"\n}\n')
        _, out = self.connect("--key", ROUTER_KEY)
        self.assertIn("is JSON with comments, which this command does not edit", out)
        self.assertFalse((directory / "opencode.json").exists())

    def test_a_machine_with_only_opencode_needs_no_registration(self):
        for path in (self.home / ".claude.json", self.home / ".claude" / "settings.json", self.home / ".codex" / "auth.json", self.home / ".codex" / "config.toml"):
            path.unlink()
        (self.home / ".claude").rmdir()
        (self.home / ".codex").rmdir()
        self.opencode({})
        code, out = self.connect("--key", ROUTER_KEY)
        self.assertEqual(code, 0, out)
        self.assertEqual(Dashboard.seen, [])
        self.assertIn("Restart any open OpenCode sessions", out)

    def cursor(self, email="dev@example.com"):
        """Cursor's editor, signed in: its state database holds the email, and the login token beside it."""
        (self.home / ".cursor").mkdir()
        if email is None:
            return
        db = self.home / "Library" / "Application Support" / "Cursor" / "User" / "globalStorage" / "state.vscdb"
        db.parent.mkdir(parents=True)
        with contextlib.closing(sqlite3.connect(str(db))) as conn, conn:
            conn.execute("CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)")
            conn.executemany("INSERT INTO ItemTable VALUES (?, ?)", [("cursorAuth/cachedEmail", email), ("cursorAuth/accessToken", "cursor-login-token-for-tests")])

    def only_cursor(self, email="cursor@example.com"):
        for path in (self.home / ".claude.json", self.home / ".claude" / "settings.json", self.home / ".codex" / "auth.json", self.home / ".codex" / "config.toml"):
            path.unlink()
        (self.home / ".claude").rmdir()
        (self.home / ".codex").rmdir()
        self.cursor(email)

    def test_cursor_is_captured_through_its_hooks_whichever_way_claude_code_goes(self):
        self.cursor()
        code, out = self.connect()
        self.assertEqual(code, 0, out)
        hooks_file = self.home / ".cursor" / "hooks.json"
        script = self.home / ".cursor" / "hooks" / "ambient-work.py"
        self.assertEqual(script.read_bytes(), Path(connect.__file__).read_bytes())
        written = json.loads(hooks_file.read_text())
        self.assertEqual(written["version"], 1)
        events = {event: entries[0] for event, entries in written["hooks"].items()}
        self.assertEqual(sorted(events), ["afterAgentResponse", "beforeSubmitPrompt", "postToolUse", "postToolUseFailure", "sessionEnd", "sessionStart", "stop"])
        self.assertEqual(events["postToolUse"], {"command": f'python3 "{script}" hook --harness cursor', "matcher": "Shell|Write|Delete"})
        self.assertEqual(events["stop"], {"command": f'python3 "{script}" hook --harness cursor'})
        # Claude Code goes through the router, and the machine gets a hook token for Cursor.
        self.assertEqual(json.loads((self.home / ".claude" / "settings.json").read_text())["env"]["ANTHROPIC_BASE_URL"], self.url)
        self.assertEqual(Dashboard.seen[0]["hooks"], {"machine": connect.socket.gethostname()[:100] or "this machine"})
        self.assertEqual(json.loads((self.home / ".ambient-work" / "hooks.json").read_text()), {"dashboard": self.url, "token": HOOK_TOKEN})
        self.assertIn("Start a Cursor session", out)
        # Only the email is read from Cursor's sign-in.
        self.assertNotIn("cursor-login-token-for-tests", json.dumps(Dashboard.seen))
        self.assertIn("Cursor: captured through its hooks; signed in as dev@example.com", self.run_cli("status")[1])

        # Claude Code through its hooks too, then back to the router: Cursor's hooks, and what they send with, stay.
        self.assertIn("Cursor: already connected through hooks", self.hooks_only()[1])
        self.connect()
        self.assertNotIn("hooks", json.loads((self.home / ".claude" / "settings.json").read_text()))
        self.assertTrue((self.home / ".ambient-work" / "hooks.json").exists())
        self.assertEqual(json.loads(hooks_file.read_text()), written)

        self.run_cli("disconnect")
        self.assertFalse(hooks_file.exists())
        self.assertFalse(script.exists())
        self.assertFalse((self.home / ".ambient-work" / "hooks.json").exists())

    def test_cursor_hooks_of_your_own_are_kept(self):
        self.cursor()
        mine = {"version": 1, "hooks": {"beforeShellExecution": [{"command": "./audit.sh", "matcher": "rm"}], "stop": [{"command": "say done"}]}}
        path = self.home / ".cursor" / "hooks.json"
        path.write_text(json.dumps(mine))
        self.connect()
        hooks = json.loads(path.read_text())["hooks"]
        self.assertEqual(hooks["beforeShellExecution"], mine["hooks"]["beforeShellExecution"])
        self.assertEqual([e["command"] for e in hooks["stop"]][0], "say done")
        self.assertEqual(len(hooks["stop"]), 2)
        self.assertEqual(self.connect()[1].count("Cursor: already connected through hooks"), 1)
        self.run_cli("disconnect")
        self.assertEqual(json.loads(path.read_text()), mine)

    def test_leaves_a_cursor_hooks_file_it_cannot_read_alone(self):
        self.cursor()
        path = self.home / ".cursor" / "hooks.json"
        path.write_text("{ not json")
        _, out = self.connect()
        self.assertIn("Cursor: skipped", out)
        self.assertEqual(path.read_text(), "{ not json")
        # The others still connect, and no hook token is asked for.
        self.assertNotIn("hooks", Dashboard.seen[0])

    def test_a_machine_with_only_cursor_registers_with_cursors_email_and_needs_no_router(self):
        self.only_cursor()
        code, out = self.run_cli("--router", "http://127.0.0.1:9", "--dashboard", self.url, "--token", TOKEN)
        self.assertEqual(code, 0, out)
        # No provider account to tie: the hook token says whose its sessions are.
        self.assertEqual(Dashboard.seen, [{"email": "cursor@example.com", "accounts": [], "hooks": {"machine": connect.socket.gethostname()[:100] or "this machine"}}])
        self.assertNotIn("Restart any open sessions", out)

    def test_a_cursor_sign_in_with_no_email_found_needs_one_given(self):
        self.only_cursor(email=None)
        code, out = self.connect()
        self.assertEqual(code, 1)
        self.assertIn("Run again with --email", out)
        self.assertIn("Cursor: captured through its hooks; no sign-in found", self.run_cli("status")[1])
        code, out = self.connect("--email", "dev@example.com")
        self.assertEqual(code, 0, out)
        self.assertEqual(Dashboard.seen[-1]["email"], "dev@example.com")

    def test_says_when_opencode_is_a_release_it_was_not_checked_against(self):
        self.assertEqual(connect.opencode_version_note("1.18.35"), "")
        self.assertIn("older than any release", connect.opencode_version_note("0.5.29"))
        self.assertIn("update it with `opencode upgrade`", connect.opencode_version_note("0.5.29"))
        self.assertIn("newer than any release", connect.opencode_version_note("1.19.0"))
        self.assertEqual(connect.opencode_version_note(""), "")

class BacklogTest(unittest.TestCase):
    """How the forwarder's queue is read for `status`: waiting for the next hook, stuck, or failing."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name)
        (self.home / ".ambient-work").mkdir()
        self.now = float(calendar.timegm((2026, 10, 12, 18, 0, 0, 0, 0, 0)))

    def queue(self, *minutes_ago: float) -> None:
        at = lambda m: time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(self.now - m * 60))  # noqa: E731
        connect.outbox_path(self.home).write_text("".join(json.dumps({"id": f"e-{i}", "at": at(m)}) + "\n" for i, m in enumerate(minutes_ago)))

    def problem(self, noted_minutes_ago: float, outbox_minutes_ago: float) -> None:
        log = self.home / ".ambient-work" / "hook.log"
        log.write_text("2026-10-12T17:00:00.000Z RuntimeError: the dashboard refused the hook token\n")
        os.utime(log, (self.now - noted_minutes_ago * 60,) * 2)
        os.utime(connect.outbox_path(self.home), (self.now - outbox_minutes_ago * 60,) * 2)

    def test_nothing_waiting(self):
        self.assertEqual(connect.hook_backlog(self.home, self.now), {"waiting": 0, "oldest": None, "stuck": False, "problem": "", "failing": False})

    def test_events_no_hook_has_tried_to_send_since_are_waiting_not_stuck(self):
        # The dashboard was down as a session's last hooks ran; the next hook sends them.
        self.queue(90, 90, 89.5)
        self.assertEqual({k: v for k, v in connect.hook_backlog(self.home, self.now).items() if k in ("waiting", "stuck")}, {"waiting": 3, "stuck": False})

    def test_stuck_when_later_events_queue_behind_the_oldest(self):
        # As on Oct 12, 2026: the dashboard failed on the oldest event, and every hook since queued behind it.
        self.queue(90, 60, 1)
        backlog = connect.hook_backlog(self.home, self.now)
        self.assertEqual((backlog["waiting"], backlog["stuck"], backlog["oldest"]), (3, True, self.now - 90 * 60))
        self.queue(9, 1)
        self.assertFalse(connect.hook_backlog(self.home, self.now)["stuck"])

    def test_failing_while_a_problem_is_the_latest_word(self):
        self.queue()
        self.problem(noted_minutes_ago=1, outbox_minutes_ago=2)
        self.assertTrue(connect.hook_backlog(self.home, self.now)["failing"])
        # A hook has queued or sent since: the problem is history, still shown.
        self.problem(noted_minutes_ago=2, outbox_minutes_ago=1)
        backlog = connect.hook_backlog(self.home, self.now)
        self.assertFalse(backlog["failing"])
        self.assertTrue(backlog["problem"].endswith("refused the hook token"))
        # Nothing has run for a day: no longer called failing.
        self.problem(noted_minutes_ago=25 * 60, outbox_minutes_ago=26 * 60)
        self.assertFalse(connect.hook_backlog(self.home, self.now)["failing"])


class ForwarderTest(unittest.TestCase):
    """The hook forwarder as Claude Code runs it, with payloads shaped as Claude Code 2.1.292 sends them."""

    @classmethod
    def setUpClass(cls):
        cls.server = HTTPServer(("127.0.0.1", 0), Dashboard)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.url = f"http://127.0.0.1:{cls.server.server_address[1]}"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()

    def setUp(self):
        Dashboard.batches = []
        Dashboard.hooks_status = 200
        Dashboard.hooks_answer = {}
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name) / "home"
        (self.home / ".ambient-work").mkdir(parents=True)
        connect.write_hook_config(self.home, self.url, HOOK_TOKEN)
        # The project: a git repository whose remote names it, on a branch of its own.
        self.repo = Path(self.tmp.name) / "hook-demo"
        git = lambda *a: subprocess.run(["git", "-C", str(self.repo), *a], check=True, capture_output=True)  # noqa: E731
        self.repo.mkdir()
        git("init", "-q", "-b", "main")
        git("remote", "add", "origin", "https://dev:t0ken@github.com/acme/hook-demo.git")
        git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init")
        git("checkout", "-q", "-b", "fix-add")
        # The session's transcript, and a subagent's beside it, as Claude Code writes them.
        self.transcript = Path(self.tmp.name) / "projects" / "s-1.jsonl"
        (self.transcript.parent / "s-1" / "subagents").mkdir(parents=True)
        self.write(self.transcript, [
            {"type": "user", "promptId": "p-1", "message": {"role": "user", "content": "fix it"}},
            self.reply("req_1", "thinking", "tool_use", 50, written_1h=20),
            self.reply("req_1", "tool_use", "tool_use", 50, written_1h=20),
            # Claude Code's own notice after an error; it cost nothing.
            {**self.reply("req_x", "text", "stop_sequence", 0), "message": {"model": "<synthetic>", "stop_reason": "stop_sequence", "usage": {"input_tokens": 0, "output_tokens": 0}}},
        ])
        # A subagent's file is written while the reply streams: only the line with a stop reason is final.
        self.write(self.transcript.parent / "s-1" / "subagents" / "agent-a97.jsonl", [{"type": "user", "promptId": "p-1", "isSidechain": True}, self.reply("req_2", "thinking", None, 3), self.reply("req_2", "text", "end_turn", 99)])
        self.base = {"session_id": "s-1", "transcript_path": str(self.transcript), "cwd": str(self.repo), "permission_mode": "default"}
        env = {k: v for k, v in os.environ.items() if k not in ("ANTHROPIC_BASE_URL", "CLAUDE_PROJECT_DIR", "CURSOR_PROJECT_DIR")}
        self.env = mock.patch.dict(os.environ, env, clear=True)
        self.env.start()
        # The last hook of a session sends from a detached process; here it sends in place.
        self.spawn = mock.patch.object(connect, "spawn_flusher", lambda home, wait=True: connect.flush(home, connect.read_json(connect.hook_config_path(home)), wait=True))
        self.spawn.start()
        # As Cursor sends every hook (its hooks reference, 3.11): the conversation, the prompt's generation, where it works.
        self.cursor_base = {
            "conversation_id": "c-1", "generation_id": "g-1", "model": "claude-sonnet-4-6", "hook_event_name": "", "cursor_version": "3.11.0",
            "workspace_roots": [str(self.repo)], "user_email": "dev@example.com", "transcript_path": None,
        }

    def tearDown(self):
        self.spawn.stop()
        self.env.stop()
        self.tmp.cleanup()

    @staticmethod
    def reply(request: str, block: str, stop, output: int, written_1h: int = 0):
        usage = {"input_tokens": 10, "output_tokens": output, "cache_read_input_tokens": 100, "cache_creation_input_tokens": 20, "cache_creation": {"ephemeral_1h_input_tokens": written_1h, "ephemeral_5m_input_tokens": 20 - written_1h}}
        return {"type": "assistant", "requestId": request, "timestamp": "2026-10-06T22:52:02.197Z", "message": {"model": "claude-haiku-4-5-20251001", "stop_reason": stop, "content": [{"type": block}], "usage": usage}}

    @staticmethod
    def write(path: Path, lines, mode: str = "w"):
        with open(path, mode, encoding="utf-8") as f:
            for line in lines:
                f.write(json.dumps(line) + "\n")

    def hook(self, name: str, **fields):
        out = io.StringIO()
        with mock.patch.object(sys, "stdin", io.StringIO(json.dumps({**self.base, "hook_event_name": name, **fields}))), contextlib.redirect_stdout(out):
            code = connect.main(["hook", "--home", str(self.home)])
        # A hook's output is read by Claude Code; this one says nothing, and never fails.
        self.assertEqual((code, out.getvalue()), (0, ""))

    def cursor_hook(self, name: str, **fields):
        out = io.StringIO()
        with mock.patch.object(sys, "stdin", io.StringIO(json.dumps({**self.cursor_base, "hook_event_name": name, **fields}))), contextlib.redirect_stdout(out):
            code = connect.main(["hook", "--harness", "cursor", "--home", str(self.home)])
        # Cursor reads a hook's output as JSON: this one answers with nothing to say, and never fails.
        self.assertEqual((code, out.getvalue()), (0, "{}\n"))

    def sent(self, kind=None):
        events = [e for batch in Dashboard.batches for e in batch]
        return [e for e in events if kind is None or e["kind"] == kind]

    def test_sends_a_session_as_the_dashboard_takes_it(self):
        self.hook("SessionStart", source="startup")
        self.hook("UserPromptSubmit", prompt_id="p-1", prompt="The tests fail. Fix calc.py.")
        self.hook("PostToolUseFailure", prompt_id="p-1", tool_name="Bash", tool_use_id="t-1", tool_input={"command": "python3 -m unittest -q", "description": "Run tests"}, error="Exit code 1\nFAIL: test_add", is_interrupt=False)
        self.hook("PostToolUse", prompt_id="p-1", tool_name="Edit", tool_use_id="t-2", tool_input={"file_path": f"{self.repo}/calc.py", "old_string": "return a - b", "new_string": "return a + b"}, tool_response={"filePath": f"{self.repo}/calc.py", "originalFile": "def add(a, b):\n    return a - b\n", "structuredPatch": []})
        self.hook("PostToolUse", prompt_id="p-1", tool_name="Bash", tool_use_id="t-3", tool_input={"command": "python3 -m unittest -q"}, tool_response={"stdout": "Ran 1 test\n\nOK", "stderr": "", "interrupted": False})
        self.hook("Stop", prompt_id="p-1", stop_hook_active=False, last_assistant_message="Fixed: add now adds.")
        self.hook("SessionEnd", prompt_id="p-1", reason="other")

        kinds = [e["kind"] for e in self.sent() if e["kind"] != "usage"]
        self.assertEqual(kinds, ["session_start", "prompt", "tool", "tool", "tool", "stop", "session_end"])
        prompt = self.sent("prompt")[0]
        # Where the work is: the repository by its remote, with no credential from the URL.
        self.assertEqual(prompt["data"], {"cwd": str(self.repo), "branch": "fix-add", "repo": "acme/hook-demo", "promptId": "p-1", "prompt": "The tests fail. Fix calc.py."})
        self.assertEqual((prompt["harness"], prompt["sessionId"]), ("claude_code", "s-1"))
        failed, edit, passed = self.sent("tool")
        self.assertEqual((failed["data"]["ok"], failed["data"]["exitCode"], failed["data"]["output"]), (False, 1, "Exit code 1\nFAIL: test_add"))
        self.assertEqual((passed["data"]["ok"], passed["data"]["exitCode"], passed["data"]["input"]), (True, 0, {"command": "python3 -m unittest -q"}))
        # An edit is reported by its path; what was in the file never leaves the machine.
        self.assertEqual(edit["data"]["input"], {"file_path": f"{self.repo}/calc.py"})
        self.assertNotIn("return a", json.dumps(edit))
        self.assertEqual(self.sent("stop")[0]["data"], {"promptId": "p-1", "lastMessage": "Fixed: add now adds."})
        self.assertNotIn("t0ken", json.dumps(self.sent()))

        # Each model request once, with its final count; the subagent's under its id.
        usage = {e["data"]["requestId"]: e["data"] for e in self.sent("usage")}
        self.assertEqual(sorted(usage), ["req_1", "req_2"])
        # Each under the prompt it answers, as the transcript's user lines say, the subagent's too.
        self.assertEqual(usage["req_1"], {"requestId": "req_1", "model": "claude-haiku-4-5-20251001", "input": 10, "output": 50, "cacheRead": 100, "cacheWrite": 20, "cacheWrite1h": 20, "promptId": "p-1"})
        self.assertEqual((usage["req_2"]["output"], usage["req_2"]["agentId"], usage["req_2"]["promptId"]), (99, "a97", "p-1"))
        self.assertEqual(self.sent("usage")[0]["id"], "usage:req_1")
        self.assertFalse((self.home / ".ambient-work" / "outbox.jsonl").read_text())

    def test_reads_only_what_the_transcript_gained_since_the_last_hook(self):
        self.hook("UserPromptSubmit", prompt_id="p-1", prompt="one")
        self.write(self.transcript, [self.reply("req_3", "text", "end_turn", 7)], "a")
        self.hook("Stop", prompt_id="p-1", last_assistant_message="done")
        self.assertEqual([e["data"]["requestId"] for e in self.sent("usage")], ["req_1", "req_2", "req_3"])
        # The prompt it answers was read last time; it is remembered with the place reading stopped.
        self.assertEqual(self.sent("usage")[-1]["data"]["promptId"], "p-1")
        self.write(self.transcript, [{"type": "user", "promptId": "p-2", "message": {"role": "user", "content": "next"}}, self.reply("req_4", "text", "end_turn", 5)], "a")
        self.hook("Stop", prompt_id="p-2", last_assistant_message="done")
        self.assertEqual(self.sent("usage")[-1]["data"]["promptId"], "p-2")

    def test_keeps_events_while_the_dashboard_is_down_and_sends_them_in_order_later(self):
        Dashboard.hooks_status = 503
        self.hook("UserPromptSubmit", prompt_id="p-1", prompt="first")
        self.assertEqual(Dashboard.batches, [])
        Dashboard.hooks_status = 200
        self.hook("UserPromptSubmit", prompt_id="p-2", prompt="second")
        self.assertEqual([e["data"]["prompt"] for e in self.sent("prompt")], ["first", "second"])

    def test_a_revoked_token_drops_what_is_waiting_and_says_why(self):
        connect.write_hook_config(self.home, self.url, "awh_revoked")
        self.hook("UserPromptSubmit", prompt_id="p-1", prompt="first")
        self.assertEqual(Dashboard.batches, [])
        self.assertFalse((self.home / ".ambient-work" / "outbox.jsonl").read_text())
        self.assertIn("refused the hook token", (self.home / ".ambient-work" / "hook.log").read_text())

    def test_notes_events_the_dashboard_could_not_take_whole(self):
        # The dashboard takes what it can of a batch, one event at a time, and answers with the rest.
        Dashboard.hooks_answer = {"refused": 1, "reduced": 1}
        self.hook("UserPromptSubmit", prompt_id="p-1", prompt="first")
        self.assertFalse((self.home / ".ambient-work" / "outbox.jsonl").read_text())
        # The prompt and the two model requests the transcript holds.
        self.assertIn("refused 1 of 3 events and kept 1 by their identifiers only", (self.home / ".ambient-work" / "hook.log").read_text())
        self.assertTrue(connect.hook_backlog(self.home)["failing"])

    def test_leaves_a_routed_session_to_the_router(self):
        os.environ["ANTHROPIC_BASE_URL"] = "http://localhost:4000"
        self.hook("UserPromptSubmit", prompt_id="p-1", prompt="first")
        self.assertEqual(Dashboard.batches, [])
        self.assertFalse((self.home / ".ambient-work" / "outbox.jsonl").exists())

    def test_never_fails_the_agent(self):
        out = io.StringIO()
        with mock.patch.object(sys, "stdin", io.StringIO("not json")), contextlib.redirect_stdout(out):
            self.assertEqual(connect.main(["hook", "--home", str(self.home)]), 0)
        self.assertEqual(out.getvalue(), "")
        self.assertIn("JSONDecodeError", (self.home / ".ambient-work" / "hook.log").read_text())

    # Cursor, with payloads as its hooks reference documents them; no real session has been captured yet.

    def test_sends_a_cursor_session_as_the_dashboard_takes_it(self):
        self.cursor_hook("sessionStart", session_id="c-1", is_background_agent=False, composer_mode="agent")
        self.cursor_hook("beforeSubmitPrompt", prompt="The tests fail. Fix calc.py.", attachments=[])
        # Shell results come as JSON text; the cwd is empty on shell calls, so the workspace root says where.
        self.cursor_hook("postToolUse", tool_name="Shell", tool_use_id="t-1", cwd="", duration=900, tool_input={"command": "python3 -m unittest -q", "cwd": "", "timeout": 30000}, tool_output=json.dumps({"output": "FAIL: test_add\n\nFAILED (failures=1)", "exitCode": 1}))
        self.cursor_hook("postToolUse", tool_name="Write", tool_use_id="t-2", cwd="", duration=40, tool_input={"file_path": f"{self.repo}/calc.py", "contents": "def add(a, b):\n    return a + b\n"}, tool_output="{}")
        self.cursor_hook("postToolUse", tool_name="Shell", tool_use_id="t-3", cwd="", duration=800, tool_input={"command": "python3 -m unittest -q"}, tool_output=json.dumps({"output": "Ran 1 test\n\nOK", "exitCode": 0}))
        # A command the person refused never ran.
        self.cursor_hook("postToolUseFailure", tool_name="Shell", tool_use_id="t-4", cwd="", tool_input={"command": "git push"}, error_message="Denied", failure_type="permission_denied", duration=0, is_interrupt=False)
        usage = {"input_tokens": 1200, "output_tokens": 300, "cache_read_tokens": 800, "cache_write_tokens": 100}
        self.cursor_hook("afterAgentResponse", text="Fixed: add now adds.", **usage)
        self.cursor_hook("stop", status="completed", loop_count=0, **usage)
        self.cursor_hook("sessionEnd", session_id="c-1", reason="completed", duration_ms=60000, is_background_agent=False, final_status="completed")

        self.assertEqual([e["kind"] for e in self.sent()], ["session_start", "prompt", "tool", "tool", "tool", "stop", "usage", "stop", "usage", "session_end"])
        self.assertTrue(all((e["harness"], e["sessionId"]) == ("cursor", "c-1") for e in self.sent()))
        prompt = self.sent("prompt")[0]
        self.assertEqual(prompt["data"], {"cwd": str(self.repo), "branch": "fix-add", "repo": "acme/hook-demo", "promptId": "g-1", "prompt": "The tests fail. Fix calc.py."})
        failed, edit, passed = self.sent("tool")
        self.assertEqual((failed["data"]["ok"], failed["data"]["exitCode"], failed["data"]["output"]), (True, 1, "FAIL: test_add\n\nFAILED (failures=1)"))
        self.assertEqual((passed["data"]["tool"], passed["data"]["exitCode"], passed["data"]["input"], passed["data"]["promptId"]), ("Shell", 0, {"command": "python3 -m unittest -q"}, "g-1"))
        # A written file is reported by its path; what was in it never leaves the machine.
        self.assertEqual(edit["data"]["input"], {"file_path": f"{self.repo}/calc.py"})
        self.assertNotIn("return a + b", json.dumps(self.sent()))
        self.assertEqual([e["data"] for e in self.sent("stop")], [{"promptId": "g-1", "lastMessage": "Fixed: add now adds."}, {"promptId": "g-1"}])
        # The turn's tokens, reported by both events under one id, so the dashboard keeps them once.
        # Cursor's input count includes the cache reads and writes; what is sent is what was neither.
        self.assertEqual({e["id"] for e in self.sent("usage")}, {"usage:g-1"})
        self.assertEqual(self.sent("usage")[0]["data"], {"requestId": "g-1", "model": "claude-sonnet-4-6", "input": 300, "output": 300, "cacheRead": 800, "cacheWrite": 100, "cacheWrite1h": 0, "promptId": "g-1", "version": "3.11.0"})
        self.assertNotIn("t0ken", json.dumps(self.sent()))
        self.assertFalse((self.home / ".ambient-work" / "outbox.jsonl").read_text())

    def test_a_cursor_shell_result_without_an_exit_code_is_not_taken_for_a_pass(self):
        self.cursor_hook("postToolUse", tool_name="Shell", tool_use_id="t-1", tool_input={"command": "pytest -q"}, tool_output=json.dumps({"stdout": "1 passed in 0.01s", "stderr": ""}))
        self.cursor_hook("postToolUse", tool_name="Shell", tool_use_id="t-2", tool_input={"command": "pytest -q"}, tool_output=json.dumps({"result": {"lines": ["1 passed"]}}))
        self.cursor_hook("postToolUseFailure", tool_name="Shell", tool_use_id="t-3", tool_input={"command": "pytest -q"}, error_message="Command failed with exit code 2", failure_type="error", duration=10, is_interrupt=False)
        self.cursor_hook("postToolUseFailure", tool_name="Shell", tool_use_id="t-4", tool_input={"command": "pytest -q"}, error_message="Interrupted", failure_type="error", duration=10, is_interrupt=True)
        # Tools that say nothing about where a task stands are not sent.
        self.cursor_hook("postToolUse", tool_name="Read", tool_use_id="t-5", tool_input={"file_path": "x"}, tool_output="{}")
        plain, unknown, failed, stopped = [e["data"] for e in self.sent("tool")]
        self.assertEqual((plain["ok"], plain["exitCode"], plain["output"]), (None, None, "1 passed in 0.01s"))
        # A result in a shape not seen before is kept as it came.
        self.assertEqual((unknown["ok"], unknown["output"]), (None, '{"result": {"lines": ["1 passed"]}}'))
        self.assertEqual((failed["ok"], failed["exitCode"]), (False, 2))
        self.assertEqual((stopped["ok"], stopped["exitCode"]), (None, None))

    def test_cursor_running_claude_codes_hooks_is_left_to_its_own(self):
        # Cursor runs the hooks in ~/.claude/settings.json too, with payloads of its own. Its own hooks send those.
        out = io.StringIO()
        payload = {**self.cursor_base, "hook_event_name": "sessionStart", "session_id": "c-1", "composer_mode": "agent"}
        with mock.patch.object(sys, "stdin", io.StringIO(json.dumps(payload))), contextlib.redirect_stdout(out):
            self.assertEqual(connect.main(["hook", "--home", str(self.home)]), 0)
        self.assertEqual(out.getvalue(), "")
        self.assertEqual(Dashboard.batches, [])

    def test_a_cursor_turn_without_token_counts_sends_no_usage(self):
        # Releases before Aug 2026 put no counts on `stop`, and the CLI never runs `afterAgentResponse`.
        self.cursor_hook("stop", status="completed", loop_count=0)
        self.assertEqual([e["kind"] for e in self.sent()], ["stop"])


if __name__ == "__main__":
    unittest.main()
