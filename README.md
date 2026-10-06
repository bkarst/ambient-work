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
pnpm dev:web                         # terminal 2 → http://localhost:4100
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
(`sk-dev-dana`, `sk-dev-lee`, `sk-dev-sam`) and start the proxy with `MODE=api` (real provider keys: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `MUSE_API_KEY` or `OPEN_ROUTER_API_KEY`) or `MODE=subscription` (the harness's own plan login; see `router/config.subscription.yaml`).

### Summaries from a real model

Without a summarizer model, cards keep their first prompt as the title. To turn summaries on against
the free OpenRouter model the dev proxy routes (any model asked for as `openrouter/<name>`):

```sh
MODE=api router/dev-proxy.sh         # needs OPEN_ROUTER_API_KEY in .env
set -a; . ./.env; set +a
AMBIENT_PROXY_URL=http://localhost:4000 AMBIENT_SYSTEM_KEY=sk-dev-system \
AMBIENT_SUMMARIZER_MODEL="openrouter/$OPEN_ROUTER_MODEL_STRING" pnpm dev:worker
```

The summarizer's own calls come back through the callback like any other. The worker records them as
overhead (`call.overhead`), with no session or task, but only under the system key: `sk-dev-system`
resolves to the LiteLLM user `ambient-work-system`.

### Real harnesses on a subscription

`MODE=subscription router/dev-proxy.sh` forwards each harness's own plan login upstream, so no
provider API key is involved and usage counts against that person's plan. The proxy identifies the
caller from a separate `x-litellm-api-key` header.

```sh
# Claude Code signed in with a Claude plan. Do not set ANTHROPIC_AUTH_TOKEN, ANTHROPIC_API_KEY or
# apiKeyHelper: any of them replaces the plan login. ENABLE_TOOL_SEARCH matters: behind a custom
# base URL Claude Code otherwise sends every tool definition in full, about 14,500 more prompt
# tokens on each call.
ENABLE_TOOL_SEARCH=true ANTHROPIC_BASE_URL=http://localhost:4000 \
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

## Run it as a service

`compose.yaml` runs the whole product on one host: the proxy, the worker, the dashboard, and the
Postgres 15, Redis 7 and S3-compatible storage (SeaweedFS) they need. Nothing has to be set first:

```sh
docker compose up --build        # then open http://localhost:4100 and create the org
```

The first start generates every secret into a volume. Back up the payload master key, without
which stored payloads cannot be read:

```sh
docker compose run --rm init-secrets python -m tools.init_secrets --show
```

By default the proxy forwards each person's own Claude or ChatGPT plan sign-in. Two variants:

```sh
docker compose -f compose.yaml -f compose.api.yaml up --build    # provider API keys from .env instead
docker compose -f compose.yaml -f compose.stub.yaml up --build   # a stub provider and the dev seed; nothing is billed
deploy/smoke.sh                                                  # with the stub: sends a call through and checks it was tracked
docker compose --profile monitoring up                           # adds Prometheus on :9090 with the alert rules
```

It is not a production deployment yet. Sign-in is not built, so the dashboard runs `next dev` with
"viewing as", and whoever opens it first becomes the org's owner. Every published port is therefore
bound to the machine itself.

## Connect a machine

Once the org exists, the dashboard's Setup page shows one line to run on each developer's machine:

```sh
curl -fsSL http://localhost:4100/install | sh -s -- --token <enrollment token>
```

It fetches `installer/connect.py` (plain Python 3, no dependencies), which finds Claude Code and
Codex, points them at the router, and registers the account each is signed in to, so that person's
work shows up under their name with nothing for an admin to do. Plan sign-ins stay as they are and
keep paying. It reads an account ID and an email, never a password, key or token; it backs up the
two files it changes; and `python3 connect.py disconnect` undoes it. `--dry-run` shows what it
would do, and `--wait 120` has it confirm that the router received a first request.

In development the enrollment token is `sk-dev-enroll` and the proxy has to run in subscription mode
(`MODE=subscription router/dev-proxy.sh`).

### Metrics

| Where | Turn it on | What it reports |
| --- | --- | --- |
| Callback, inside the proxy | `AMBIENT_CALLBACK_METRICS_PORT=9464` | Records enqueued, written, buffered, dropped and failed; secrets masked; bodies withheld; whether the LiteLLM release is a supported one |
| Worker | `AMBIENT_WORKER_METRICS_PORT=9465` | Calls by outcome; how many records are waiting and how old the oldest is; dead letters; summarizer requests, latency, tokens and cost; routed and overhead cost; the kill switch |

Both serve `/metrics` in the Prometheus text format. `deploy/prometheus/alerts.yml` holds the alerts.

### Kill switch

```sh
pnpm kill-switch on      # or: docker compose exec worker pnpm kill-switch on
pnpm kill-switch         # shows where it stands
pnpm kill-switch off
```

While it is on, model traffic is untouched and every call is still recorded with its tokens and
cost, but nothing else happens: no sessions, tasks, status changes, summaries or stored bodies. Work
done meanwhile never becomes tasks, and the dashboard says that tracking is paused.

See [`AGENTS.md`](AGENTS.md) for the layout, commands and invariants.
