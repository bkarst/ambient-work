# Ambient Work

Turns coding-agent traffic (Claude Code, Codex, OpenCode and others) routed through LiteLLM into tasks with a
title, status and cost, shown on a Kanban board. Spec: [`spec/ambient-work-spec.md`](spec/ambient-work-spec.md).

## Run it locally

Needs Node 22+, pnpm, Python 3.11+ with uv, and Postgres and Redis on localhost.

```sh
cp .env.example .env                 # then fix AMBIENT_PAYLOAD_DIR
createdb ambient_work
pnpm install
pnpm db:migrate && pnpm db:seed

pnpm dev:worker                      # terminal 1
pnpm dev:web                         # terminal 2 → http://localhost:3000
pnpm replay --pace 300               # terminal 3: scripted agent sessions; watch the board move
```

`pnpm replay` writes call records straight onto the Redis Stream. To exercise the real proxy and
callback instead, without spending on a model provider:

```sh
(cd router && uv sync --extra proxy)
router/dev-proxy.sh                                  # LiteLLM on :4000 with a stub provider
pnpm replay --via-proxy http://localhost:4000
```

To point a real harness at the dev proxy, use one of the dev keys in `router/dev_auth.py`
(`sk-dev-dana`, `sk-dev-lee`, `sk-dev-sam`) and start the proxy with `MODE=api` (real provider keys: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `MUSE_API_KEY`) or `MODE=subscription` (the harness's own plan login; see `router/config.subscription.yaml`).

### Real harnesses on a subscription

`MODE=subscription router/dev-proxy.sh` forwards each harness's own plan login upstream, so no
provider API key is involved and usage counts against that person's plan. The proxy identifies the
caller from a separate `x-litellm-api-key` header.

```sh
# Claude Code signed in with a Claude plan. Do not set ANTHROPIC_AUTH_TOKEN, ANTHROPIC_API_KEY or
# apiKeyHelper: any of them replaces the plan login.
ANTHROPIC_BASE_URL=http://localhost:4000 \
ANTHROPIC_CUSTOM_HEADERS="x-litellm-api-key: Bearer sk-dev-dana" claude

# Codex signed in with ChatGPT (the same block works in ~/.codex/config.toml).
codex -c 'model_provider="ambient"' -c 'model_providers.ambient={ name = "Ambient", base_url = "http://localhost:4000/codex", wire_api = "responses", requires_openai_auth = true, http_headers = { "x-litellm-api-key" = "Bearer sk-dev-lee" } }'
```

Then `pnpm --filter @ambient/worker start --drain` (or a running `pnpm dev:worker`) turns the
captured calls into tasks.

### OpenCode

OpenCode connects through a provider entry in `opencode.json` (project root or `~/.config/opencode/`).
The router recognizes it on any of the three wire formats; prefer a provider that speaks Responses or
Messages, because OpenCode sends no cache hints on Chat Completions and the same work costs several
times more there.

```jsonc
{
  "provider": {
    // A provider OpenCode already knows: override where it points. `meta` speaks /v1/responses.
    "meta": { "options": { "baseURL": "http://localhost:4000/v1", "apiKey": "sk-dev-dana" } }
    // Or name your own. "@ai-sdk/anthropic" speaks /v1/messages, "@ai-sdk/openai-compatible" chat completions.
    // "router": { "npm": "@ai-sdk/anthropic", "options": { "baseURL": "http://localhost:4000/v1", "apiKey": "sk-dev-dana" },
    //             "models": { "muse-spark-1.3-contributor": {} } }
  }
}
```

```sh
MODE=api router/dev-proxy.sh         # needs MUSE_API_KEY in .env; routes muse-* to https://api.meta.ai/v1
opencode run -m meta/muse-spark-1.3-contributor "Fix the failing test and commit"
```

See [`AGENTS.md`](AGENTS.md) for the layout, commands and invariants.
