#!/usr/bin/env bash
# Runs the LiteLLM proxy with the Ambiently callback for local development.
#   MODE=stub (default)   a stub provider answers model calls, so nothing is billed
#   MODE=api              real providers, paid by ANTHROPIC_API_KEY / OPENAI_API_KEY / MUSE_API_KEY /
#                         OPEN_ROUTER_API_KEY
#   MODE=subscription     real providers, paid by each harness's own subscription login
set -euo pipefail
cd "$(dirname "$0")"
# config.env holds the settings that are not secret. The shell's own values win over it, and .env over both.
shell_env="$(export -p)"
set -a; . ../config.env; eval "$shell_env"; [ -f ../.env ] && . ../.env; set +a
unset shell_env

PORT="${PORT:-4000}"
MODE="${MODE:-stub}"
# An enrolled machine has ANTHROPIC_BASE_URL pointing at this proxy (connect.py writes it into
# Claude Code's settings, and Claude Code exports it to the shells it runs). LiteLLM reads the same
# variable for its own upstream, so left in place the proxy would forward every request to itself.
unset ANTHROPIC_BASE_URL ANTHROPIC_CUSTOM_HEADERS ANTHROPIC_AUTH_TOKEN OPENAI_BASE_URL
CONFIG=config.dev.yaml
case "$MODE" in
  stub)
    STUB_PORT="${STUB_PORT:-4010}"
    uv run python dev/stub_provider.py "$STUB_PORT" &
    trap 'kill %1 2>/dev/null || true' EXIT
    export ANTHROPIC_API_KEY=stub ANTHROPIC_API_BASE="http://localhost:$STUB_PORT"
    export OPENAI_API_KEY=stub OPENAI_API_BASE="http://localhost:$STUB_PORT/v1"
    export MUSE_API_KEY=stub MUSE_API_BASE="http://localhost:$STUB_PORT/v1"
    export OPEN_ROUTER_API_KEY=stub OPEN_ROUTER_API_BASE="http://localhost:$STUB_PORT/v1"
    ;;
  api) ;;
  subscription)
    CONFIG=config.subscription.yaml
    # A provider key in the environment would be used instead of the caller's login.
    unset ANTHROPIC_API_KEY ANTHROPIC_API_BASE OPENAI_API_KEY OPENAI_API_BASE
    ;;
  *) echo "unknown MODE=$MODE (stub, api, subscription)" >&2; exit 2 ;;
esac
# LiteLLM refuses to start without a master key. Requests use the dev keys in dev_auth.py instead,
# which are public, so this proxy listens only on this machine unless AMBIENT_PROXY_HOST says otherwise.
export LITELLM_MASTER_KEY="${LITELLM_MASTER_KEY:-sk-$(openssl rand -hex 32)}"
export AMBIENT_DEV_KEYS="${AMBIENT_DEV_KEYS:-1}"
export AMBIENT_STATE_DIR="${AMBIENT_STATE_DIR:-$PWD/../var/state}"
uv run litellm --config "${CONFIG_OVERRIDE:-$CONFIG}" --host "${AMBIENT_PROXY_HOST:-127.0.0.1}" --port "$PORT"
