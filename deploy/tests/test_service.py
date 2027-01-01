"""The parts of `pnpm service` (deploy/ambiently) that need no launchd: reading the .env, finding
Postgres and Redis, talking to Redis, reading the logs, and judging the status from its rows.

    python3 -m unittest discover deploy/tests
"""

import contextlib
import importlib.machinery
import importlib.util
import io
import json
import os
import plistlib
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

# The script has no .py extension, so it is loaded by path.
_loader = importlib.machinery.SourceFileLoader("service", str(Path(__file__).resolve().parents[1] / "ambiently"))
service = importlib.util.module_from_spec(importlib.util.spec_from_loader("service", _loader))
_loader.exec_module(service)


class DotenvTest(unittest.TestCase):
    def test_reads_it_as_the_shell_would(self) -> None:
        with tempfile.TemporaryDirectory() as repo, mock.patch.object(service, "REPO", Path(repo)):
            (Path(repo) / ".env").write_text(
                "# A comment = not a value\n"
                "export AMBIENT_A=one\n"
                'AMBIENT_B="two words"\n'
                "AMBIENT_C='single # not a comment'\n"
                "AMBIENT_D=value # a trailing comment\n"
                "AMBIENT_E=\n"
                "not a line\n"
                "  AMBIENT_F = spaced\n",
                encoding="utf-8",
            )
            self.assertEqual(
                service.dotenv(),
                {"AMBIENT_A": "one", "AMBIENT_B": "two words", "AMBIENT_C": "single # not a comment", "AMBIENT_D": "value", "AMBIENT_E": "", "AMBIENT_F": "spaced"},
            )

    def test_env_wins_over_the_committed_config(self) -> None:
        with tempfile.TemporaryDirectory() as repo, mock.patch.object(service, "REPO", Path(repo)):
            (Path(repo) / "config.env").write_text("AMBIENT_A=committed\nAMBIENT_B=committed\n", encoding="utf-8")
            self.assertEqual(service.dotenv(), {"AMBIENT_A": "committed", "AMBIENT_B": "committed"})
            (Path(repo) / ".env").write_text("AMBIENT_B=mine\nAMBIENT_C=secret\n", encoding="utf-8")
            self.assertEqual(service.dotenv(), {"AMBIENT_A": "committed", "AMBIENT_B": "mine", "AMBIENT_C": "secret"})

    def test_no_env_file_is_no_values(self) -> None:
        with tempfile.TemporaryDirectory() as repo, mock.patch.object(service, "REPO", Path(repo)):
            self.assertEqual(service.dotenv(), {})


class AddressTest(unittest.TestCase):
    def test_postgres_over_tcp(self) -> None:
        self.assertEqual(service.postgres_address({}), ("localhost", 5432))
        self.assertEqual(service.postgres_address({"AMBIENT_DATABASE_URL": "postgres://u:p@db.internal:6543/x"}), ("db.internal", 6543))

    def test_postgres_over_a_socket_as_libpq_has_it(self) -> None:
        self.assertEqual(service.postgres_address({"AMBIENT_DATABASE_URL": "postgres:///ambient_work"}), "/tmp/.s.PGSQL.5432")
        self.assertEqual(
            service.postgres_address({"AMBIENT_DATABASE_URL": "postgres:///ambient_work?host=/var/run/postgresql"}),
            "/var/run/postgresql/.s.PGSQL.5432",
        )

    def test_redis(self) -> None:
        self.assertEqual(service.redis_address({}), ("localhost", 6379))
        self.assertEqual(service.redis_address({"AMBIENT_REDIS_URL": "rediss://:secret@cache:6380/2"}), ("cache", 6380))


class StaleLockTest(unittest.TestCase):
    """A Postgres lock file left from before the Mac restarted, as on Nov 9, 2026: it named pid 763,
    which macOS had given to useractivityd, and Postgres would not start until it was removed."""

    BOOTED = 1794271414.0

    def setUp(self) -> None:
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.agents = Path(home.name) / "LaunchAgents"
        self.agents.mkdir()
        self.data = Path(home.name) / "postgresql@14"
        self.data.mkdir()
        self.lock = self.data / "postmaster.pid"
        patch = mock.patch.object(service, "AGENTS", self.agents)
        patch.start()
        self.addCleanup(patch.stop)

    def agent(self, name: str, spec: dict) -> None:
        with (self.agents / f"{name}.plist").open("wb") as f:
            plistlib.dump(spec, f)

    def homebrew(self) -> None:
        self.agent("sh.brew.postgresql@14", {"Label": "sh.brew.postgresql@14", "KeepAlive": True,
                                              "ProgramArguments": ["/usr/local/opt/postgresql@14/bin/postgres", "-D", str(self.data)]})

    def write_lock(self, written: float, port: int = 5432) -> None:
        self.lock.write_text(f"763\n{self.data}\n1794116179\n{port}\n/tmp\nlocalhost\n 251736189     65536\nstopping\n", encoding="utf-8")
        os.utime(self.lock, (written, written))

    def test_finds_one_written_before_the_mac_started_for_the_port_the_worker_uses(self) -> None:
        self.homebrew()
        self.write_lock(self.BOOTED - 3600)
        self.assertEqual(service.stale_lock(("localhost", 5432), self.BOOTED), ("sh.brew.postgresql@14", self.lock, "763"))
        self.assertEqual(service.stale_lock("/tmp/.s.PGSQL.5432", self.BOOTED), ("sh.brew.postgresql@14", self.lock, "763"))

    def test_leaves_a_running_postgres_another_port_and_one_elsewhere_alone(self) -> None:
        self.homebrew()
        self.write_lock(self.BOOTED + 60)
        self.assertIsNone(service.stale_lock(("localhost", 5432), self.BOOTED))
        self.write_lock(self.BOOTED - 3600, port=5433)
        self.assertIsNone(service.stale_lock(("localhost", 5432), self.BOOTED))
        self.write_lock(self.BOOTED - 3600)
        self.assertIsNone(service.stale_lock(("db.internal", 5432), self.BOOTED))
        self.assertIsNone(service.stale_lock(("localhost", 5432), None))

    def test_reads_the_data_directory_from_pgdata_and_skips_other_agents(self) -> None:
        (self.agents / "broken.plist").write_text("not a plist", encoding="utf-8")
        self.agent("com.example.other", {"Label": "com.example.other", "ProgramArguments": ["/usr/bin/true", "-D", str(self.data)]})
        self.write_lock(self.BOOTED - 3600)
        self.assertIsNone(service.stale_lock(("localhost", 5432), self.BOOTED))
        self.agent("local.pg", {"Label": "local.pg", "ProgramArguments": ["/opt/pg/bin/postgres"], "EnvironmentVariables": {"PGDATA": str(self.data)}})
        self.assertEqual(service.stale_lock(("localhost", 5432), self.BOOTED), ("local.pg", self.lock, "763"))

    def test_clearing_removes_it_and_has_launchd_start_postgres(self) -> None:
        self.homebrew()
        self.write_lock(self.BOOTED - 3600)
        with mock.patch.object(service, "boot_time", return_value=self.BOOTED), mock.patch.object(service, "launchctl") as launchctl:
            said = service.clear_stale_lock(("localhost", 5432))
        self.assertFalse(self.lock.exists())
        self.assertIn("pid 763", said)
        launchctl.assert_called_once_with("kickstart", f"{service.domain()}/sh.brew.postgresql@14")
        with mock.patch.object(service, "boot_time", return_value=self.BOOTED), mock.patch.object(service, "launchctl") as launchctl:
            self.assertIsNone(service.clear_stale_lock(("localhost", 5432)))
        launchctl.assert_not_called()

    def test_the_worker_clears_it_while_it_waits(self) -> None:
        up = iter([False, True])
        out = io.StringIO()
        with mock.patch.object(service, "reachable", side_effect=lambda address: address != ("localhost", 5432) or next(up)), \
                mock.patch.object(service, "clear_stale_lock", return_value="removed it") as clear, \
                mock.patch.object(service.time, "sleep"), contextlib.redirect_stdout(out):
            service.wait_for({"Postgres": ("localhost", 5432), "Redis": ("localhost", 6379)})
        clear.assert_called_once_with(("localhost", 5432))
        self.assertIn("[service] Postgres: removed it", out.getvalue())

    def test_status_says_why_postgres_is_down(self) -> None:
        self.homebrew()
        self.write_lock(self.BOOTED - 3600)
        with mock.patch.object(service, "reachable", return_value=False), mock.patch.object(service, "boot_time", return_value=self.BOOTED):
            row = service.postgres_row(("localhost", 5432))
        self.assertEqual((row["state"], row["level"]), ("down", "red"))
        self.assertIn("left from before the Mac restarted", row["detail"])
        self.lock.unlink()
        with mock.patch.object(service, "reachable", return_value=False), mock.patch.object(service, "boot_time", return_value=self.BOOTED):
            self.assertEqual(service.postgres_row(("localhost", 5432))["detail"], "nothing answers at localhost:5432; the worker waits for it")


class RedisProtocolTest(unittest.TestCase):
    def test_encode(self) -> None:
        self.assertEqual(service.encode(["XLEN", "ambient:calls"]), b"*2\r\n$4\r\nXLEN\r\n$13\r\nambient:calls\r\n")

    def test_replies(self) -> None:
        replies = io.BytesIO(b"+OK\r\n:42\r\n$3\r\nfoo\r\n$-1\r\n*2\r\n:1\r\n*1\r\n$1\r\nx\r\n-ERR no such key\r\n")
        self.assertEqual(service.read_reply(replies), "OK")
        self.assertEqual(service.read_reply(replies), 42)
        self.assertEqual(service.read_reply(replies), "foo")
        self.assertIsNone(service.read_reply(replies))
        self.assertEqual(service.read_reply(replies), [1, ["x"]])
        error = service.read_reply(replies)
        self.assertIsInstance(error, service.RedisError)
        self.assertEqual(str(error), "ERR no such key")
        with self.assertRaises(OSError):
            service.read_reply(replies)

    def test_waiting_counts_as_the_worker_does(self) -> None:
        group = ["name", "ambient-workers", "consumers", 1, "pending", 2, "last-delivered-id", "1-0", "entries-read", 9, "lag", 3]
        other = ["name", "someone-else", "pending", 50, "lag", 50]
        with mock.patch.object(service, "redis", return_value=[[other, group], 11, 4]):
            self.assertEqual(service.waiting({}), (5, 4))

    def test_set_aside_counts_both_kinds_and_dates_the_latest(self) -> None:
        with mock.patch.object(service, "redis", return_value=[2, [["1791329021036-0", ["data", "{}"]]]]):
            self.assertEqual(service.set_aside({}), (2, 1791329021.036))
        with mock.patch.object(service, "redis", return_value=[0, []]):
            self.assertEqual(service.set_aside({}), (0, None))

    def test_retry_gives_records_back_and_clears_notes_of_dropped_events(self) -> None:
        note = json.dumps({"orgId": "o", "harness": "claude_code", "sessionId": "s-9", "events": 40, "error": "boom", "at": "2026-10-13T10:00:00Z"})
        dead = [["1-0", ["data", '{"call_id":"a"}']], ["2-0", ["hooks", note]], ["3-0", ["data", '{"call_id":"b"}']]]
        sent = []

        def fake(env, *commands):
            sent.extend(commands)
            first = commands[0][0]
            if first == "XRANGE":
                return [dead]
            if first == "XADD":
                return ["9-0", service.RedisError("OOM")]
            return [1]

        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(service, "redis", side_effect=fake), mock.patch.object(service, "dotenv", return_value={}), contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = service.retry()
        self.assertEqual(sent[1:], [
            ["XADD", "ambient:calls", "*", "data", '{"call_id":"a"}'], ["XADD", "ambient:calls", "*", "data", '{"call_id":"b"}'],
            # The record that could not be put back stays where it was; the note is cleared.
            ["XDEL", "ambient:calls:dead", "1-0", "2-0"],
        ])
        self.assertEqual(code, 1)
        self.assertIn("Gave 1 call record back to the worker", out.getvalue())
        self.assertIn("dropped 40 hook events of session s-9 (claude_code)", out.getvalue())
        self.assertIn("1 could not be put back", err.getvalue())

    def test_retry_clears_notes_of_tool_events_and_never_puts_them_on_the_stream(self) -> None:
        note = json.dumps({"orgId": "o", "connectionId": "c-1", "tool": "monday", "kind": "work_item_changed", "error": "boom", "at": "2026-10-15T10:00:00Z"})
        dead = [["1-0", ["pms", note]], ["2-0", ["data", '{"call_id":"a"}']]]
        sent = []

        def fake(env, *commands):
            sent.extend(commands)
            return [dead] if commands[0][0] == "XRANGE" else ["9-0"] if commands[0][0] == "XADD" else [1]

        out = io.StringIO()
        with mock.patch.object(service, "redis", side_effect=fake), mock.patch.object(service, "dotenv", return_value={}), contextlib.redirect_stdout(out):
            code = service.retry()
        self.assertEqual(code, 0)
        self.assertEqual(sent[1:], [["XADD", "ambient:calls", "*", "data", '{"call_id":"a"}'], ["XDEL", "ambient:calls:dead", "2-0", "1-0"]])
        self.assertIn("gave up on a monday work_item_changed event of connection c-1", out.getvalue())
        self.assertIn("A tool event cannot be given back", out.getvalue())

    def test_tool_notes_are_counted_by_tool(self) -> None:
        entries = [["1-0", ["data", "{}"]], ["2-0", ["pms", json.dumps({"tool": "jira"})]], ["3-0", ["pms", json.dumps({"tool": "jira"})]], ["4-0", ["hooks", "{}"]], ["5-0", ["pms", "not json"]]]
        with mock.patch.object(service, "redis", return_value=[entries]):
            self.assertEqual(service.tool_notes({}), {"jira": 2, "tool": 1})

    def test_waiting_without_the_group_counts_the_stream(self) -> None:
        # XINFO GROUPS on a stream that does not exist yet is an error reply.
        with mock.patch.object(service, "redis", return_value=[service.RedisError("ERR no such key"), 7, 0]):
            self.assertEqual(service.waiting({}), (7, 0))


class LogTest(unittest.TestCase):
    def setUp(self) -> None:
        self.logs = tempfile.TemporaryDirectory()
        self.addCleanup(self.logs.cleanup)
        patch = mock.patch.object(service, "LOGS", Path(self.logs.name))
        patch.start()
        self.addCleanup(patch.stop)

    def write(self, text: str) -> None:
        (Path(self.logs.name) / "worker.log").write_text(text, encoding="utf-8")

    def test_this_run_is_the_lines_after_the_latest_banner(self) -> None:
        self.write(
            "from before\n"
            f"{service.BANNER}worker (pid 100), 2026-10-07 10:00:00\n"
            "\x1b[32m[worker] consuming ambient:calls\x1b[0m\n"
            f"{service.BANNER}worker (pid 200), 2026-10-07 11:00:00\n"
            "migrating\n"
        )
        self.assertEqual(service.this_run("worker"), ["migrating"])
        self.assertEqual(service.this_run("worker", "200"), ["migrating"])
        # A run the log has moved past says nothing.
        self.assertEqual(service.this_run("worker", "100"), [])
        self.assertEqual(service.worker_ready("200"), "")

    def test_worker_ready_reads_through_colour(self) -> None:
        self.write(f"{service.BANNER}worker (pid 100), 2026-10-07 10:00:00\n\x1b[32m[worker] consuming ambient:calls\x1b[0m\n")
        self.assertEqual(service.worker_ready("100"), "[worker] consuming ambient:calls")

    def test_no_banner_is_all_one_run(self) -> None:
        self.write("one\ntwo\n")
        self.assertEqual(service.this_run("worker"), ["one", "two"])

    def test_no_log_is_no_lines(self) -> None:
        self.assertEqual(service.this_run("worker"), [])


class UptimeTest(unittest.TestCase):
    def test_as_ps_reports_it(self) -> None:
        cases = {"   00:42\n": "42s", "05:03": "5m", "02:05:03": "2h 5m", "3-02:05:03": "3d 2h", "": ""}
        for etime, shown in cases.items():
            with self.subTest(etime=etime), mock.patch.object(service.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, stdout=etime)):
                self.assertEqual(service.uptime("1"), shown)


class ChosenTest(unittest.TestCase):
    def setUp(self) -> None:
        # The parts depend on .env and on what launchd has installed; on this machine, neither counts.
        for name, value in (("dotenv", {}), ("installed", None)):
            patcher = mock.patch.object(service, name, return_value=value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_parts_in_order_or_all(self) -> None:
        self.assertEqual(service.chosen(["web", "proxy"]), ["proxy", "web"])
        self.assertEqual(service.chosen([]), list(service.PARTS))
        self.assertEqual(service.chosen([], menu=True), list(service.PARTS) + [service.MENU])

    def test_the_menu_only_where_it_counts(self) -> None:
        with self.assertRaises(service.Problem):
            service.chosen([service.MENU])
        with self.assertRaises(service.Problem):
            service.chosen(["database"], menu=True)


class DashboardOnlyTest(unittest.TestCase):
    """AMBIENT_DASHBOARD_ONLY=1, against a launchd that only remembers what was loaded. Nothing here
    reaches the real one, or the real home directory."""

    ON, OFF = {"AMBIENT_DASHBOARD_ONLY": "1"}, {"AMBIENT_DASHBOARD_ONLY": "0"}

    def setUp(self) -> None:
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.home = Path(home.name)
        self.loaded, self.calls, self.env = {}, [], dict(self.OFF)
        for name, value in {
            "AGENTS": self.home / "LaunchAgents", "LOGS": self.home / "Logs", "FORWARDER": self.home / ".ambient-work",
            "launchctl": self.launchctl, "dotenv": lambda: dict(self.env), "node_arch": lambda: None, "agent_path": lambda: "/usr/bin:/bin",
            "preflight": lambda parts: None, "reachable": lambda address: True, "settle": lambda parts, before: None, "status": lambda as_json=False: 0,
            "start_menu": lambda: service.load(service.MENU, b"menu"),
        }.items():
            patcher = mock.patch.object(service, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def launchctl(self, verb: str, *args: str) -> subprocess.CompletedProcess:
        part = args[-1].rsplit("ambient-work.", 1)[-1].replace(".plist", "")
        self.calls.append((verb, part))
        if verb == "bootstrap":
            self.loaded[part] = True
        elif verb == "bootout":
            self.loaded.pop(part, None)
        elif verb == "print":
            return subprocess.CompletedProcess([], 0 if part in self.loaded else 1, stdout="\tstate = running\n\tpid = 1\n", stderr="")
        return subprocess.CompletedProcess([], 0, stdout="", stderr="")

    def cli(self, *args: str) -> tuple:
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(service.sys, "platform", "darwin"), contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = service.main(list(args))
        return code, out.getvalue() + err.getvalue()

    def at_login(self) -> list:
        return sorted(p.name.split(".")[1] for p in service.AGENTS.glob("*.plist"))

    def test_start_turns_the_rest_off_and_turning_it_back_brings_everything_back(self) -> None:
        self.cli("start", "--mode", "api")
        self.assertEqual(sorted(self.loaded), ["menu", "proxy", "web", "worker"])

        self.env, self.calls = dict(self.ON), []
        code, said = self.cli("start")
        self.assertEqual((code, sorted(self.loaded), self.at_login()), (0, ["web"], ["web"]))
        self.assertIn("turned off proxy (api mode), worker, menu, now and at login", said)
        # The dashboard reads the setting as it starts, so it has to have been started again.
        self.assertIn(("bootstrap", "web"), self.calls)
        self.assertIn("Already on", self.cli("start")[1])

        self.env, self.calls = dict(self.OFF), []
        self.cli("start")
        self.assertEqual(sorted(self.loaded), ["menu", "proxy", "web", "worker"])
        self.assertIn(("bootstrap", "web"), self.calls)

    def test_from_nothing_it_starts_only_the_dashboard(self) -> None:
        self.env = {**self.ON, "AMBIENT_WEBHOOK_URL": TunnelTest.URL}
        self.cli("start")
        self.assertEqual(sorted(self.loaded), ["web"])

    def test_naming_another_part_is_refused_but_stopping_one_still_on_is_not(self) -> None:
        self.cli("start")
        self.env = dict(self.ON)
        for command in ("start", "restart"):
            code, said = self.cli(command, "worker")
            self.assertEqual(code, 1)
            self.assertIn("Only the dashboard runs while AMBIENT_DASHBOARD_ONLY is 1", said)
        self.assertIn("worker", self.loaded)
        self.cli("stop", "worker")
        self.assertNotIn("worker", self.loaded)

    def ran(self, part: str) -> tuple:
        """What `run <part>` becomes, and the commands it ran first."""
        class Became(Exception):
            pass

        before = []
        def became(_: str, cmd: list) -> None:
            raise Became(cmd)
        with mock.patch.object(service.os, "chdir"), mock.patch.object(service.os, "execvp", side_effect=became), mock.patch.object(service.time, "sleep"), \
                mock.patch.object(service.subprocess, "run", side_effect=lambda cmd, **_: before.append(cmd) or subprocess.CompletedProcess(cmd, 0)), \
                mock.patch.object(service, "wait_for", side_effect=lambda services: before.append(sorted(services))), \
                mock.patch.dict(os.environ), contextlib.redirect_stdout(io.StringIO()):
            try:
                service.run(part, None)
            except Became as e:
                return e.args[0], before
            except SystemExit:
                return None, before
        return None, before

    def test_at_login_the_dashboard_migrates_and_the_others_do_not_run(self) -> None:
        self.assertEqual(self.ran("web"), (["pnpm", "dev:web"], []))
        self.assertEqual(self.ran("worker")[1], [["Postgres", "Redis"], ["pnpm", "db:migrate"]])
        self.cli("start")
        # The setting changed and nobody ran `start` before the next login.
        self.env = dict(self.ON)
        for part in ("proxy", "worker", "tunnel"):
            self.assertEqual(self.ran(part), (None, []))
        self.assertEqual(self.ran("web"), (["pnpm", "dev:web"], [["Postgres"], ["pnpm", "db:migrate"]]))
        self.assertEqual(sorted(self.loaded), ["web"])

    def test_says_which_agents_the_proxy_leaves_behind(self) -> None:
        connect = service.importlib.util.spec_from_file_location("connect_for_service", service.INSTALLER)
        module = service.importlib.util.module_from_spec(connect)
        service.sys.modules["connect_for_service"] = module
        self.addCleanup(service.sys.modules.pop, "connect_for_service")
        connect.loader.exec_module(module)
        (self.home / ".codex").mkdir()
        (self.home / ".claude").mkdir()
        # A project folder named after the product is not the proxy, and neither is the hooks' dashboard.
        (self.home / ".codex/config.toml").write_text('[projects."/Users/x/ambient-work"]\ntrust_level = "trusted"\n', encoding="utf-8")
        (self.home / ".claude/settings.json").write_text(json.dumps({"permissions": {"allow": ["Bash(curl http://localhost:4000/health)"]}}), encoding="utf-8")
        self.assertEqual(service.agents_on_proxy(), [])
        (self.home / ".codex/config.toml").write_text(module.codex_config("", "http://localhost:4000", "sk-dev-enroll"), encoding="utf-8")
        (self.home / ".claude/settings.json").write_text(json.dumps({"env": {"ANTHROPIC_BASE_URL": "http://localhost:4000"}}), encoding="utf-8")
        self.env = dict(self.ON)
        self.assertIn("Claude Code and Codex on this Mac still send requests to the proxy, which is off", self.cli("start")[1])
        # A router somewhere else is not the one this turns off.
        (self.home / ".codex/config.toml").write_text(module.codex_config("", "https://router.acme.example", "sk-dev-enroll"), encoding="utf-8")
        self.assertEqual(service.agents_on_proxy(), ["Claude Code"])

    def test_status_shows_the_dashboard_and_postgres_and_the_events_kept_back(self) -> None:
        self.env = dict(self.ON)
        self.cli("start")
        service.FORWARDER.mkdir()
        (service.FORWARDER / "hooks.json").write_text("{}", encoding="utf-8")
        backlog = {"waiting": 3, "oldest": 0.0, "stuck": True, "problem": "", "failing": False}
        with mock.patch.object(service, "http_status", return_value=200), mock.patch.object(service, "uptime", return_value="1m"), mock.patch.object(service, "hook_backlog", return_value=backlog):
            rows = service.check({part: service.installed(part) for part in service.service_parts(self.env)})
        self.assertEqual([(r["name"], r["level"]) for r in rows], [("web", "green"), ("postgres", "green"), ("hooks", "yellow")])
        self.assertIn("3 Claude Code events kept on this machine", rows[2]["detail"])
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            service.show(rows, {"web": service.installed("web")})
        self.assertIn("Dashboard only (AMBIENT_DASHBOARD_ONLY): nothing new is recorded.", out.getvalue())


class AgentPlistTest(unittest.TestCase):
    def spec(self, part: str, arch: object) -> dict:
        with mock.patch.object(service, "node_arch", return_value=arch), mock.patch.object(service, "agent_path", return_value="/usr/bin:/bin"):
            return plistlib.loads(service.agent_plist(part, "api"))

    def test_passes_the_architecture_node_runs_as_by_arch_s_name(self) -> None:
        self.assertEqual(self.spec("worker", "x64")["ProgramArguments"][-3:], ["worker", "--arch", "x86_64"])
        self.assertEqual(self.spec("worker", None)["ProgramArguments"][-2:], ["run", "worker"])

    def test_only_the_proxy_has_a_mode_and_the_worker_may_be_throttled(self) -> None:
        proxy, worker = self.spec("proxy", None), self.spec("worker", None)
        self.assertEqual(proxy["EnvironmentVariables"], {"PATH": "/usr/bin:/bin", "MODE": "api"})
        self.assertEqual(proxy["ProcessType"], "Interactive")
        self.assertNotIn("MODE", worker["EnvironmentVariables"])
        self.assertNotIn("ProcessType", worker)


class ToolRowsTest(unittest.TestCase):
    TEXT = "\n".join([
        "# HELP ambient_pms_connections Connections to tools, by tool and state.",
        "# TYPE ambient_pms_connections gauge",
        'ambient_pms_connections{tool="jira",state="connected"} 1',
        'ambient_pms_connections{tool="monday",state="connected"} 2',
        'ambient_pms_budget_remaining{tool="monday"} 640',
        'ambient_pms_budget_limit{tool="monday"} 1000',
        'ambient_worker_calls_total{result="processed"} 12',
        'ambient_odd{note="say \\"hi\\""} 1',
        "ambient_worker_up 1",
    ])

    def test_reads_the_text_format_as_the_worker_writes_it(self) -> None:
        samples = service.parse_metrics(self.TEXT)
        self.assertIn(("ambient_pms_connections", {"tool": "monday", "state": "connected"}, 2.0), samples)
        self.assertIn(("ambient_worker_up", {}, 1.0), samples)
        self.assertIn(("ambient_odd", {"note": 'say \\"hi\\"'}, 1.0), samples)

    def test_a_row_per_connected_tool_green_with_monday_s_calls_left(self) -> None:
        rows = service.tool_rows(service.parse_metrics(self.TEXT), {}, 9465)
        self.assertEqual([(r["name"], r["state"], r["level"]) for r in rows], [("jira", "connected", "green"), ("monday", "connected", "green")])
        self.assertEqual(rows[1]["detail"], "2 connections, 640 of 1,000 calls left today")
        self.assertEqual(service.tool_rows(service.parse_metrics("ambient_worker_up 1"), {}, 9465), [])

    def test_red_on_a_failing_credential_an_event_set_aside_silent_webhooks_or_no_calls_left(self) -> None:
        def state(lines: list, notes: dict = None) -> tuple:
            [r] = service.tool_rows(service.parse_metrics("\n".join(lines)), notes or {}, 9465)
            return r["state"], r["level"]

        self.assertEqual(state(['ambient_pms_connections{tool="jira",state="credential_failed"} 1']), ("credential failing", "red"))
        self.assertEqual(state(['ambient_pms_connections{tool="jira",state="connected"} 1'], {"jira": 2}), ("2 set aside", "red"))
        # A tool can have events set aside even after its last connection went.
        self.assertEqual(state([], {"monday": 1}), ("1 set aside", "red"))
        self.assertEqual(state(['ambient_pms_connections{tool="monday",state="connected"} 1', 'ambient_pms_budget_remaining{tool="monday"} 0', 'ambient_pms_budget_limit{tool="monday"} 1000']), ("out of calls", "red"))
        silent = ['ambient_pms_connections{tool="monday",state="connected"} 1', 'ambient_pms_missed_last_hour{tool="monday"} 3']
        self.assertEqual(state(silent), ("webhooks silent", "red"))
        # One or two can be a webhook still in flight when the poll ran.
        self.assertEqual(state(silent[:1] + ['ambient_pms_missed_last_hour{tool="monday"} 2']), ("connected", "green"))
        self.assertEqual(state(['ambient_pms_connections{tool="jira",state="waiting_for_webhook"} 1']), ("polling", "green"))

    def test_no_metrics_is_shown_and_not_trouble(self) -> None:
        [row] = service.tool_rows(None, {}, 9465)
        self.assertEqual((row["name"], row["state"], row["level"]), ("tools", "no metrics", "yellow"))
        self.assertIn(":9465", row["detail"])
        green = [{"name": name, "state": "", "level": "green", "detail": "", "note": ""} for name in service.PARTS + ("postgres", "redis")]
        out = io.StringIO()
        with mock.patch.object(service, "check", return_value=green + [row]), mock.patch.object(service, "installed", return_value={"Label": "x"}), contextlib.redirect_stdout(out):
            self.assertEqual(service.status(as_json=True), 0)

    def test_the_worker_serves_metrics_on_the_default_port_unless_env_names_one(self) -> None:
        self.assertEqual(service.worker_metrics_port({}), 9465)
        self.assertEqual(service.worker_metrics_port({"AMBIENT_WORKER_METRICS_PORT": "9500"}), 9500)
        self.assertEqual(service.worker_metrics_port({"AMBIENT_WORKER_METRICS_PORT": "0"}), 0)
        self.assertIsNone(service.worker_metrics(0))


class TunnelTest(unittest.TestCase):
    URL = "https://acme-webhooks.ngrok-free.dev"

    def test_runs_only_for_an_ngrok_domain_over_https(self) -> None:
        self.assertEqual(service.tunnel_url({"AMBIENT_WEBHOOK_URL": self.URL + "/"}), self.URL)
        self.assertIsNone(service.tunnel_url({"AMBIENT_WEBHOOK_URL": "https://hooks.acme.example"}))
        self.assertIsNone(service.tunnel_url({"AMBIENT_WEBHOOK_URL": "http://x.ngrok-free.dev"}))
        self.assertIsNone(service.tunnel_url({"AMBIENT_WEBHOOK_URL": ""}))
        self.assertIsNone(service.tunnel_url({}))
        # A host that only ends in the same letters is not ngrok's.
        self.assertIsNone(service.tunnel_url({"AMBIENT_WEBHOOK_URL": "https://evilngrok-free.dev"}))

    def test_forwards_the_dashboard_behind_the_policy_with_the_inspector_off(self) -> None:
        cmd = service.tunnel_command(self.URL)
        self.assertEqual(cmd[:3], ["ngrok", "http", "127.0.0.1:4100"])
        self.assertEqual(cmd[cmd.index("--url") + 1], self.URL)
        self.assertEqual(cmd[cmd.index("--traffic-policy-file") + 1], str(service.TUNNEL_POLICY))
        self.assertTrue(service.TUNNEL_POLICY.exists())
        self.assertIn("--inspect=false", cmd)

    def test_is_a_part_while_wanted_or_installed(self) -> None:
        with mock.patch.object(service, "installed", return_value=None):
            self.assertEqual(service.service_parts({"AMBIENT_WEBHOOK_URL": self.URL}), service.PARTS + ("tunnel",))
            self.assertEqual(service.service_parts({}), service.PARTS)
            with mock.patch.object(service, "dotenv", return_value={"AMBIENT_WEBHOOK_URL": self.URL}):
                self.assertEqual(service.chosen([]), list(service.PARTS) + ["tunnel"])
                self.assertEqual(service.chosen(["tunnel"]), ["tunnel"])
            with mock.patch.object(service, "dotenv", return_value={}):
                with self.assertRaises(service.Problem):
                    service.chosen(["tunnel"])
        # Installed and no longer wanted, it can still be stopped.
        with mock.patch.object(service, "installed", return_value={"Label": "x"}):
            self.assertIn("tunnel", service.service_parts({}))

    LOG = [
        't=2026-10-15T10:00:00-0500 lvl=info msg="open config file" path="/Users/x/ngrok.yml" err=nil',
        't=2026-10-15T10:00:01-0500 lvl=info msg="client session established" obj=tunnels.session',
        't=2026-10-15T10:00:01-0500 lvl=info msg="started tunnel" obj=tunnels name=command_line addr=http://localhost:4100 url=https://acme-webhooks.ngrok-free.dev',
    ]

    def test_reads_ngrok_s_log(self) -> None:
        self.assertEqual(service.tunnel_state(self.LOG[:1]), ("connecting", ""))
        self.assertEqual(service.tunnel_state(self.LOG), ("online", ""))
        lost = self.LOG + ['t=2026-10-15T11:00:00-0500 lvl=warn msg="failed to reconnect session" obj=tunnels.session err="dial tcp: lookup connect.ngrok-agent.com: no such host"']
        self.assertEqual(service.tunnel_state(lost), ("connecting", "dial tcp: lookup connect.ngrok-agent.com: no such host"))
        self.assertEqual(service.tunnel_state(lost + [self.LOG[1]]), ("online", ""))
        taken = ['t=2026-10-15T10:00:01-0500 lvl=eror msg="session closing" obj=tunnels.session err="failed to start tunnel: The endpoint is already online. ERR_NGROK_334"']
        self.assertEqual(service.tunnel_state(taken)[0], "failed")
        crashed = ['t=2026-10-15T10:00:01-0500 lvl=crit msg="command failed" err="authentication failed: Your account could not be authenticated."']
        self.assertEqual(service.tunnel_state(crashed), ("failed", "authentication failed: Your account could not be authenticated."))
        # A normal stop closes the session with no error.
        self.assertEqual(service.tunnel_state(self.LOG + ['lvl=info msg="session closing" obj=tunnels.session err=<nil>'])[0], "online")

    def test_rows_red_when_off_or_failing_and_yellow_while_reconnecting(self) -> None:
        def row(state, lines, url=self.URL):
            r = service.tunnel_row(url, state, lines, "running 3m")
            return r["state"], r["level"]

        self.assertEqual(row({"pid": "9", "state": "running"}, self.LOG), ("running 3m", "green"))
        self.assertEqual(row(None, []), ("off", "red"))
        self.assertEqual(row({"pid": "9"}, ['lvl=crit msg="command failed" err="authentication failed"']), ("failing", "red"))
        self.assertEqual(row({"pid": "9"}, self.LOG[:1]), ("running 3m", "yellow"))
        self.assertEqual(row({"last exit code": "1"}, []), ("restarting", "yellow"))
        self.assertEqual(row({"pid": "9"}, self.LOG, url=None), ("not wanted", "yellow"))
        self.assertIn("acme-webhooks.ngrok-free.dev", service.tunnel_row(self.URL, {"pid": "9"}, self.LOG, "")["detail"])


class StatusTest(unittest.TestCase):
    def status(self, rows: list, on: bool = True) -> tuple:
        out = io.StringIO()
        with mock.patch.object(service, "check", return_value=rows), mock.patch.object(service, "installed", return_value={"Label": "x"} if on else None), contextlib.redirect_stdout(out):
            code = service.status(as_json=True)
        return code, json.loads(out.getvalue())

    def row(self, name: str, level: str) -> dict:
        return {"name": name, "state": "", "level": level, "detail": "", "note": ""}

    def test_events_waiting_and_a_quit_menu_are_not_trouble(self) -> None:
        rows = [self.row(name, "green") for name in service.PARTS + ("postgres", "redis")] + [self.row("hooks", "yellow"), self.row(service.MENU, "yellow")]
        code, shown = self.status(rows)
        self.assertEqual(code, 0)
        self.assertEqual(shown["healthy"], True)
        self.assertEqual(shown["on"], True)
        self.assertEqual(shown["rows"], rows)

    def test_events_stuck_or_set_aside_are_trouble(self) -> None:
        # As on Oct 12, 2026: everything answered, and no Claude Code work reached the dashboard for a day.
        green = [self.row(name, "green") for name in service.PARTS + ("postgres", "redis")]
        stuck = service.hooks_row({"waiting": 3256, "oldest": 1791823478.0, "stuck": True, "problem": "", "failing": False})
        self.assertEqual((stuck["state"], stuck["level"]), ("3256 stuck", "red"))
        self.assertEqual(self.status(green + [stuck])[1]["healthy"], False)
        failing = service.hooks_row({"waiting": 0, "oldest": None, "stuck": False, "problem": "RuntimeError: the dashboard refused the hook token", "failing": True})
        self.assertEqual((failing["state"], failing["level"], failing["detail"]), ("failing", "red", "RuntimeError: the dashboard refused the hook token"))
        self.assertEqual(self.status(green + [failing])[1]["healthy"], False)
        aside = service.set_aside_row(21, 1791328561.23)
        self.assertEqual((aside["state"], aside["level"]), ("21 items", "red"))
        self.assertIn("pnpm service retry", aside["note"])
        self.assertEqual(self.status(green + [aside])[1]["healthy"], False)
        waiting = service.hooks_row({"waiting": 3, "oldest": 1791823478.0, "stuck": False, "problem": "", "failing": False})
        self.assertEqual(self.status(green + [waiting])[1]["healthy"], True)

    def test_a_part_still_starting_is_trouble(self) -> None:
        rows = [self.row(name, "yellow" if name == "worker" else "green") for name in service.PARTS + ("postgres", "redis")]
        code, shown = self.status(rows, on=False)
        self.assertEqual(code, 1)
        self.assertEqual(shown["healthy"], False)
        self.assertEqual(shown["on"], False)


if __name__ == "__main__":
    unittest.main()
