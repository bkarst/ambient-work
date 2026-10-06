"""The install command, run against a made-up home directory and a stand-in dashboard.

    python3 -m unittest discover installer/tests
"""

import base64
import contextlib
import io
import json
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import connect  # noqa: E402

TOKEN = "enroll-token-for-tests"
CODEX_BEFORE = 'model = "gpt-6-astra"\nmodel_provider = "openai"\nmodel_reasoning_effort = "medium"\n\n[projects."/Users/dev/app"]\ntrust_level = "trusted"\n\n[tui]\ntheme = "dark"\n'


def jwt(claims: dict) -> str:
    part = lambda value: base64.urlsafe_b64encode(json.dumps(value).encode()).decode().rstrip("=")  # noqa: E731
    return f"{part({'alg': 'none'})}.{part(claims)}.signature"


class Dashboard(BaseHTTPRequestHandler):
    """Answers as the proxy's health check and the dashboard's enrollment endpoint would."""

    seen: list = []
    calls = 0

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
        if self.headers.get("authorization") != f"Bearer {TOKEN}":
            return self._send(401, {"error": "The enrollment token is missing or wrong"})
        Dashboard.calls += 1
        return self._send(200, {"enrolled": True, "email": "dev@example.com", "calls": Dashboard.calls})

    def do_POST(self):  # noqa: N802
        body = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)))
        if self.headers.get("authorization") != f"Bearer {TOKEN}":
            return self._send(401, {"error": "The enrollment token is missing or wrong"})
        Dashboard.seen.append(body)
        return self._send(200, {"email": body["email"], "created": True, "calls": 3, "board": "http://dash/board"})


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
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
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


if __name__ == "__main__":
    unittest.main()
