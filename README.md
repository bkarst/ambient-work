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

Without the proxy and the system key, cards keep their first prompt as the title. With them, the
summarizer uses `muse-spark-1.3-contributor` unless `AMBIENT_SUMMARIZER_MODEL` names another model:

```sh
MODE=api router/dev-proxy.sh         # needs MUSE_API_KEY in .env
AMBIENT_PROXY_URL=http://localhost:4000 AMBIENT_SYSTEM_KEY=sk-dev-system pnpm dev:worker
```

Any model the dev proxy routes will do, such as the free OpenRouter model (`openrouter/<name>`, with
`OPEN_ROUTER_API_KEY`): add `AMBIENT_SUMMARIZER_MODEL="openrouter/$OPEN_ROUTER_MODEL_STRING"` after
`set -a; . ./.env; set +a`.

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

OpenCode runs on the org's provider keys, so it needs a router key of its own per person and
machine. Create one on the Setup page (it is shown once, inside the install line), then run that
line: it checks the key with the router, points OpenCode's `anthropic` (Messages) and `openai`
(Responses) providers at the router with it, and writes Ambient Work's plugin to
`~/.config/opencode/plugins/`. The plugin adds each shell command's exit code, the branch and the
repository to every request OpenCode sends the router; OpenCode keeps all three from the model.

```sh
curl -fsSL http://localhost:4100/install | sh -s -- --token sk-dev-enroll --key awk_…
MODE=api router/dev-proxy.sh         # real providers: claude-*, gpt-*, muse-* and openrouter/*
opencode run -m openai/gpt-5.2 "Fix the failing test and commit"
```

Models the router serves under other names go in the provider's `models` in `opencode.json`; the
install command keeps them. Avoid providers that speak Chat Completions
(`@ai-sdk/openai-compatible`): OpenCode sends no cache hints there, and the same work costs several
times more. The Setup page says when that happens, and which OpenCode release each session ran.
`deploy/compat-opencode.sh` checks the newest OpenCode release against the router every week.

## Keep it running on a Mac

Harnesses the install command pointed at the router stop working while the proxy is down, so on a
Mac you develop on, let launchd run the proxy, the worker and the dashboard. They start now, at every
login, and again whenever one stops:

```sh
pnpm service start                 # on, now and at every login; the proxy in subscription mode (--mode api|stub)
pnpm service status                # what runs, whether it answers, what is waiting
pnpm service logs worker -f        # follow a log; all of them are in ~/Library/Logs/ambient-work/
pnpm service restart worker        # pick up a change to the worker or the proxy; the dashboard reloads on its own
pnpm service stop                  # off, now and at login
pnpm service retry                 # give the worker back what it set aside, once the cause is fixed
```

It needs the setup above done once (`.env`, `pnpm install`, `uv sync`, the database), and Postgres
and Redis started at login by something else, such as `brew services start postgresql@15` and
`brew services start redis`. The worker waits for them and applies migrations each time it starts.
The agents run this checkout as it is on disk; to work on the worker with file watching,
`pnpm service stop worker` and run `pnpm dev:worker` as usual. `start` records the PATH and the
architecture node runs as in your shell (x86_64 in a terminal under Rosetta), so the agents load the
same tools and native modules; run it again after changing either. macOS reports the agents as
background items the first time, under System Settings, General, Login Items & Extensions.

`start` also puts an icon in the menu bar, built on the spot from `deploy/menu-bar.swift` (it needs
the Xcode Command Line Tools). Its menu opens the dashboard, shows each part's state from
`pnpm service status --json`, and restarts the services or opens their logs. The icon turns into a
warning, and a notification says what is wrong, while something is down or work stops reaching the
dashboard: Claude Code hook events stuck on this machine, the forwarder failing, or anything the
worker set aside after five failed tries. `pnpm service stop menu` removes just the icon, and
`pnpm service start menu` brings it back.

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
keep paying. It reads an account ID and an email, never a password, key or token; it backs up each
file it changes; and `python3 connect.py disconnect` undoes it. `--dry-run` shows what it
would do, and `--wait 120` has it confirm that the router received a first request.

Cursor cannot go through the router: its agent makes its model requests from Cursor's servers. When
the command finds Cursor (`~/.cursor`, or `cursor` or `cursor-agent` on the PATH) it writes
`~/.cursor/hooks.json` instead, and Cursor's hooks send each session to the dashboard
(`/api/v1/hooks`) with a hook token issued to that machine. The same happens for Claude Code with
`--hooks-only`, which keeps Remote Control working.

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
