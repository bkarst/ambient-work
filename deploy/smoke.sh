#!/usr/bin/env bash
# Checks a running Compose stack end to end: one model call through the proxy has to come out of
# the worker as a processed call, the kill switch has to stop the next one from being parsed, and a
# session on a branch naming a Jira issue has to be linked to it and its link written, in the fake Jira
# the stub stack connects.
# Start the stack on the stub provider first, so nothing is billed:
#   docker compose -f compose.yaml -f compose.stub.yaml up --build --detach
set -euo pipefail
cd "$(dirname "$0")/.."
compose=(docker compose -f compose.yaml -f compose.stub.yaml)
# `compose exec` skips the entrypoint that loads the generated secrets (the database address among
# them), so commands run inside a container go through the same wrapper.
in_worker=("${compose[@]}" exec -T worker sh /deploy/with-secrets.sh)
proxy="http://127.0.0.1:${PROXY_PORT:-4000}"
web="http://127.0.0.1:${WEB_PORT:-4100}"

wait_for() {
  for _ in $(seq 1 120); do curl -fsS -o /dev/null "$1" && return 0; sleep 2; done
  echo "timed out waiting for $1" >&2
  return 1
}
metric() { curl -fsS "$1" | grep -E "^$2 " | awk '{print $2}'; }
wait_metric() {
  for _ in $(seq 1 "${4:-45}"); do [ "$(metric "$1" "$2" || true)" = "$3" ] && return 0; sleep 2; done
  echo "expected $2 to reach $3; it is '$(metric "$1" "$2" || true)'" >&2
  return 1
}
call() {
  curl -fsS -o /dev/null "$proxy/v1/messages" \
    -H 'x-api-key: sk-dev-dana' -H 'anthropic-version: 2023-06-01' -H 'content-type: application/json' \
    -H 'user-agent: claude-cli/2.1.291 (external, cli)' -H "x-claude-code-session-id: $1" \
    -d '{"model":"claude-haiku-4-5","max_tokens":100,"tools":[{"name":"Bash","description":"Bash","input_schema":{"type":"object"}}],"messages":[{"role":"user","content":"Fix the failing test."}]}'
}

wait_for "$proxy/health/liveliness"
wait_for http://127.0.0.1:9465/metrics
wait_for http://127.0.0.1:9464/metrics

call 5f0c2a9e-cccc-4c0a-9d6e-00000000000c
wait_metric http://127.0.0.1:9464/metrics ambient_callback_written_total 1
wait_metric http://127.0.0.1:9465/metrics 'ambient_worker_calls_total\{result="processed"\}' 1
echo "ok: a call went from the proxy to the worker"

"${in_worker[@]}" pnpm kill-switch on
call 5f0c2a9e-dddd-4c0a-9d6e-00000000000d
wait_metric http://127.0.0.1:9465/metrics 'ambient_worker_calls_total\{result="paused"\}' 1
wait_metric http://127.0.0.1:9465/metrics ambient_kill_switch_orgs 1
"${in_worker[@]}" pnpm kill-switch off
echo "ok: the kill switch recorded a call without parsing it"

# The association step looks at a task once its work settles (half a minute), and the link is written
# on its debounce (three minutes), so the second wait is long.
"${in_worker[@]}" pnpm replay jiraKeyCollision
wait_metric http://127.0.0.1:9465/metrics 'ambient_associations_total\{tool="jira",method="branch",outcome="linked"\}' 1 60
echo "ok: a session on a branch naming PAY-1 was linked to the fake Jira's PAY-1, not to Ambiently's"
wait_metric http://127.0.0.1:9465/metrics 'ambient_pms_link_writes_total\{tool="jira",outcome="ok"\}' 1 180
echo "ok: the link was written into the fake Jira"

wait_for "$web/board"
echo "ok: the dashboard answers"
