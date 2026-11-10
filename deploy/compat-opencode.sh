#!/usr/bin/env bash
# The weekly compatibility run for OpenCode (spec § Testing strategy, Compatibility). Installs a
# release, the newest by default, and runs one session through the router with Ambiently's plugin,
# against the stub provider: the model asks for one shell command, a test run whose output says
# nothing, so only the plugin's exit code can tell the worker it failed. Then it checks that the
# worker recognized the harness and its release, took the repository and branch from the plugin, and
# recorded the failed run. Nothing reaches a real provider.
#
#   deploy/compat-opencode.sh                      # the newest OpenCode
#   OPENCODE_VERSION=1.18.35 deploy/compat-opencode.sh
#
# Needs Postgres and Redis on their usual ports, Node with pnpm, uv, git and psql. It empties and uses
# a database of its own (COMPAT_DATABASE_URL) and a stream of its own, so it can run beside a dev stack.
set -euo pipefail
cd "$(dirname "$0")/.."
VERSION="${OPENCODE_VERSION:-latest}"
DB="${COMPAT_DATABASE_URL:-postgres://localhost:5432/ambient_work_compat}"
PROXY_PORT="${COMPAT_PROXY_PORT:-4031}"
STUB_PORT="${COMPAT_STUB_PORT:-4032}"
ROUTER="http://localhost:$PROXY_PORT"
WORK="$(mktemp -d)"
PIDS=()
cleanup() { for pid in "${PIDS[@]}"; do kill "$pid" 2>/dev/null || true; done; rm -rf "$WORK"; }
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; [ -f "$WORK/proxy.log" ] && tail -20 "$WORK/proxy.log" >&2; exit 1; }

# What the proxy and the worker share, and nothing from a .env file: LiteLLM loads one if it finds it.
export AMBIENT_STREAM="ambient:compat" AMBIENT_PAYLOAD_DIR="$WORK/payloads" AMBIENT_STATE_DIR="$WORK/state" AMBIENT_CALLBACK_METRICS_PORT=0
export AMBIENT_DATABASE_URL="$DB"

echo "== database and stream"
psql -q "${DB%/*}/postgres" -c "drop database if exists ${DB##*/}" -c "create database ${DB##*/}"
pnpm --silent --filter @ambiently/db exec tsx src/migrate.ts >/dev/null
pnpm --silent --filter @ambiently/db exec tsx src/seed.ts >/dev/null
redis-cli -u "${AMBIENT_REDIS_URL:-redis://localhost:6379}" del "$AMBIENT_STREAM" >/dev/null

echo "== router in stub mode on $ROUTER"
(cd router && exec uv run python dev/stub_provider.py "$STUB_PORT") >"$WORK/stub.log" 2>&1 &
PIDS+=($!)
(cd router && ANTHROPIC_API_KEY=stub ANTHROPIC_API_BASE="http://localhost:$STUB_PORT" LITELLM_MASTER_KEY="sk-$(openssl rand -hex 16)" AMBIENT_DEV_KEYS=1 \
  exec uv run litellm --config config.dev.yaml --host 127.0.0.1 --port "$PROXY_PORT") >"$WORK/proxy.log" 2>&1 &
PIDS+=($!)
for _ in $(seq 1 90); do curl -sf "$ROUTER/health/liveliness" >/dev/null && break; sleep 1; done
curl -sf "$ROUTER/health/liveliness" >/dev/null || fail "the router did not start"

echo "== OpenCode $VERSION"
if [ -n "${OPENCODE_BIN:-}" ]; then
  OC="$OPENCODE_BIN"
else
  npm install --prefix "$WORK/oc" --no-audit --no-fund --loglevel=error "opencode-ai@$VERSION" >/dev/null
  # npm may skip the package's install script, which fetches the binary for this platform.
  "$WORK/oc/node_modules/.bin/opencode" --version >/dev/null 2>&1 || node "$WORK/oc/node_modules/opencode-ai/postinstall.mjs" >/dev/null
  OC="$WORK/oc/node_modules/.bin/opencode"
fi
INSTALLED="$("$OC" --version | tail -1)"
echo "installed $INSTALLED"

# A home with what the install command writes: the anthropic provider pointed at the router, and the plugin.
mkdir -p "$WORK/home/.config/opencode/plugins" "$WORK/repo"
python3 -c 'import sys; sys.path.insert(0, "installer"); import connect; open(sys.argv[1], "w").write(connect.opencode_plugin(sys.argv[2]))' \
  "$WORK/home/.config/opencode/plugins/ambient-work.js" "$ROUTER"
cat >"$WORK/home/.config/opencode/opencode.json" <<JSON
{
  "permission": { "bash": "allow", "edit": "allow" },
  "provider": { "anthropic": { "options": { "baseURL": "$ROUTER/v1", "apiKey": "sk-dev-lee" }, "models": { "claude-stub-1": {} } } }
}
JSON

# A project whose one test fails.
cd "$WORK/repo"
git init -q -b main && git config user.name compat && git config user.email compat@example.test
git remote add origin git@github.com:acme/compat-demo.git
printf 'import unittest\n\nclass T(unittest.TestCase):\n    def test_it(self):\n        self.assertEqual(1, 2)\n' >test_compat.py
git add -A && git commit -qm init
echo "== one session"
HOME="$WORK/home" XDG_CONFIG_HOME= XDG_DATA_HOME= XDG_CACHE_HOME= XDG_STATE_HOME= \
  timeout 300 "$OC" run -m anthropic/claude-stub-1 "STUB_RUN: python3 -m unittest -q 2>/dev/null" </dev/null >"$WORK/run.log" 2>&1 || { cat "$WORK/run.log" >&2; fail "opencode run failed or took over 5 minutes"; }
cd - >/dev/null

echo "== worker"
pnpm --silent --filter @ambiently/worker exec tsx src/main.ts --drain >"$WORK/worker.log" 2>&1 || { cat "$WORK/worker.log" >&2; fail "the worker failed"; }

q() { psql -qAt "$DB" -c "$1"; }
SESSION="$(q "select harness || '|' || coalesce(harness_version, '') || '|' || coalesce(repo, '') || '|' || coalesce(branch, '') from session where harness = 'opencode'")"
FAILED_RUNS="$(q "select count(*) from signal where kind = 'test_run' and outcome = 'failure'")"
CALLS="$(q "select count(*) from call")"
echo "session: $SESSION; calls: $CALLS; failed test runs: $FAILED_RUNS"
[ -n "$SESSION" ] || fail "no OpenCode session was recorded: the adapter does not recognize OpenCode $INSTALLED"
[ "$SESSION" = "opencode|$INSTALLED|acme/compat-demo|main" ] || fail "expected opencode|$INSTALLED|acme/compat-demo|main"
[ "$CALLS" -ge 2 ] || fail "expected the tool call and the reply after it, got $CALLS calls"
[ "$FAILED_RUNS" = "1" ] || fail "the failed test run was not recorded: the plugin's exit code did not reach the worker"
echo "OK: OpenCode $INSTALLED works through the router"
