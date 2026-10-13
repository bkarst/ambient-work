"""The parts of `pnpm service` (deploy/ambient-work) that need no launchd: reading the .env, finding
Postgres and Redis, talking to Redis, reading the logs, and judging the status from its rows.

    python3 -m unittest discover deploy/tests
"""

import contextlib
import importlib.machinery
import importlib.util
import io
import json
import plistlib
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

# The script has no .py extension, so it is loaded by path.
_loader = importlib.machinery.SourceFileLoader("service", str(Path(__file__).resolve().parents[1] / "ambient-work"))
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
    def test_parts_in_order_or_all(self) -> None:
        self.assertEqual(service.chosen(["web", "proxy"]), ["proxy", "web"])
        self.assertEqual(service.chosen([]), list(service.PARTS))
        self.assertEqual(service.chosen([], menu=True), list(service.PARTS) + [service.MENU])

    def test_the_menu_only_where_it_counts(self) -> None:
        with self.assertRaises(service.Problem):
            service.chosen([service.MENU])
        with self.assertRaises(service.Problem):
            service.chosen(["database"], menu=True)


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
