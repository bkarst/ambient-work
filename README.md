# Ambiently

Turns coding-agent traffic (Claude Code, Codex, OpenCode and others) routed through LiteLLM into tasks with a
title, status and cost, shown on a Kanban board. Spec: [`spec/ambiently-spec.md`](spec/ambiently-spec.md).

> [!WARNING]
> **Pre-release: there is no sign-in yet.** The dashboard runs with a development sign-in, so whoever
> can open it can view as anyone in the org, prompts and code included, and the first person to open a
> new one becomes its owner. Keep it reachable from your own machine only. The dashboard, the dev proxy
> and the Compose stack all listen on 127.0.0.1, and every page of a development dashboard says so. To
> listen on a network anyway, which is safe only on one you trust completely, run
> `pnpm --filter web dev -H 0.0.0.0` or `AMBIENT_PROXY_HOST=0.0.0.0 router/dev-proxy.sh`. Sign-in is
> step 11 of the spec's remaining work.

## Run it locally

Needs Node 22+, pnpm, Python 3.11+ with uv, and Postgres and Redis on localhost.

```sh
createdb ambient_work
pnpm install
pnpm db:migrate && pnpm db:seed

pnpm dev:worker                      # terminal 1
pnpm dev:web                         # terminal 2 → http://localhost:4100
pnpm replay --pace 300               # terminal 3: scripted agent sessions; watch the board move
```

### Settings

- **`config.env`** is committed and holds every setting that is not secret: the database, Redis, where
  payloads go, the summarizer's model.
- **`.env`** is never committed. It holds keys and tokens, and what belongs to one machine or account,
  such as the webhook domain. You can start without one; `cp .env.example .env` when you need it.

Both use the same names. A value in `.env` wins over `config.env`, so change a setting for yourself in
`.env` and for everyone in `config.env`. Docker Compose reads `.env` but not `config.env`.

### Sample data

From a fresh pull, with Postgres running and no `.env`, this sets up the database and fills it:

```sh
pnpm install && (createdb ambient_work 2>/dev/null; pnpm db:migrate) && pnpm db:seed
pnpm dev:web                         # http://localhost:4100
```

You get a dashboard in use: a made-up company with four teams, eight people and about 60 tasks in every
state, with their summaries, costs, history and Jira links. All of it is invented, loading it calls no
model, and its dates count back from today.

The command is safe to run again. What `pnpm db:seed` does depends on what the database holds:

| The database has | `pnpm db:seed` |
| --- | --- |
| no org | loads the sample data |
| the sample data | changes nothing; `pnpm db:reset` reloads it with today's dates |
| an org of your own | leaves the sample data out and your org alone |

The database is `postgres://localhost:5432/ambient_work`, from `config.env`, unless
`AMBIENT_DATABASE_URL` is set in `.env` or the shell.

- **Already use Ambiently on this machine?** Run `pnpm install && pnpm sample` instead. It keeps the
  sample in a database of its own (`ambient_work_sample`), loads it afresh each time and opens a
  dashboard on it at http://127.0.0.1:4101.
- **Skip the seed** and the dashboard opens on its first-run screen, which offers the same data behind
  "Explore with sample data".
- **Set up your own org** from the banner on any page, or at `/welcome`. That deletes the sample.
- **`pnpm db:reset`** empties the database first. It refuses when the database holds an org of your
  own, unless you add `--force`.

The stories are in `services/worker/src/sample/stories/`: to add a card, describe the session that
would have produced it.

### Scripted sessions and the dev proxy

`pnpm replay` writes call records straight onto the Redis Stream. To exercise the real proxy and
callback instead, without spending on a model provider:

```sh
(cd router && uv sync --extra proxy)
router/dev-proxy.sh                                  # LiteLLM on :4000 with a stub provider
pnpm replay --via-proxy http://localhost:4000
```

To point a real harness at the dev proxy, use one of the dev keys in `router/dev_auth.py`
(`sk-dev-dana`, `sk-dev-lee`, `sk-dev-sam`). They are public, so only a proxy started with
`AMBIENT_DEV_KEYS=1` accepts them: `dev-proxy.sh` sets it, and listens only on this machine
(`AMBIENT_PROXY_HOST` changes that). Start the proxy with `MODE=api` (real provider keys: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `MUSE_API_KEY` or `OPEN_ROUTER_API_KEY`) or `MODE=subscription` (the harness's own plan login; see `router/config.subscription.yaml`).

### Summaries from a real model

Without the proxy and the system key, cards keep their first prompt as the title. With them, the
summarizer uses the model `AMBIENT_SUMMARIZER_MODEL` names in `config.env`, which also has the proxy's
address:

```sh
MODE=api router/dev-proxy.sh         # needs MUSE_API_KEY in .env
AMBIENT_SYSTEM_KEY=sk-dev-system pnpm dev:worker
```

Any model the dev proxy routes will do, such as the free OpenRouter model (`openrouter/<name>`, with
`OPEN_ROUTER_API_KEY`): after `. ./config.env`, add
`AMBIENT_SUMMARIZER_MODEL="openrouter/$OPEN_ROUTER_MODEL_STRING" AMBIENT_SUMMARIZER_REASONING_EFFORT=none`.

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
codex -c 'model_provider="ambient"' -c 'model_providers.ambient={ name = "Ambiently", base_url = "http://localhost:4000/codex", wire_api = "responses", requires_openai_auth = true, http_headers = { "x-litellm-api-key" = "Bearer sk-dev-lee" } }'
```

Then `pnpm --filter @ambiently/worker start --drain` (or a running `pnpm dev:worker`) turns the
captured calls into tasks.

### OpenCode

OpenCode runs on the org's provider keys, so it needs a router key of its own per person and
machine. Create one on the Setup page (it is shown once, inside the install line), then run that
line: it checks the key with the router, points OpenCode's `anthropic` (Messages) and `openai`
(Responses) providers at the router with it, and writes Ambiently's plugin to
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

It needs the setup above done once (`pnpm install`, `uv sync`, the database), and Postgres
and Redis started at login by something else, such as `brew services start postgresql@15` and
`brew services start redis`. The worker waits for them and applies migrations each time it starts.
When the Mac shuts down before Postgres has stopped, Postgres can find its own lock file at the next
login and refuse to start; while the worker waits, it removes that file (only one written before the
Mac last started, for the Postgres a launchd agent runs on the port the settings name) and starts Postgres.
The agents run this checkout as it is on disk; to work on the worker with file watching,
`pnpm service stop worker` and run `pnpm dev:worker` as usual. `start` records the PATH and the
architecture node runs as in your shell (x86_64 in a terminal under Rosetta), so the agents load the
same tools and native modules; run it again after changing either. macOS reports the agents as
background items the first time, under System Settings, General, Login Items & Extensions.

### Only the dashboard

Set `AMBIENT_DASHBOARD_ONLY=1` in `.env` (for this machine) or `config.env` (for everyone), then:

```sh
pnpm service start                 # the dashboard alone, now and at every login
```

- **Nothing else runs.** The proxy, the worker, the webhook tunnel and the menu bar item are left out,
  and turned off if they were on. Redis is not needed. The dashboard applies the migrations, which is
  otherwise the worker's job.
- **The dashboard takes nothing in.** It refuses Claude Code's and Cursor's hook events, new machines,
  and deliveries from Jira and monday.com, and every page says so. Machines that send hook events keep
  them (up to 20 MB each) and send them once the setting is off.
- **Agents that go through the proxy stop working**, since it is off. `start` names any on this Mac;
  `python3 installer/connect.py disconnect` puts them back on their own settings.

To go back, set it to 0 and run `pnpm service start` again, with `--mode api` if the proxy ran in that
mode. `pnpm dev:web` follows the setting too, once restarted. What you start by hand, such as
`pnpm dev:worker`, still starts.

### Jira and monday.com

People connect Jira and monday.com in Settings → Integrations through Ambiently's OAuth apps, as an
org admin: "Connect Jira" or "Connect monday.com" sends them to the tool's consent screen and back.
Each app is registered once (Atlassian's Developer Console, monday.com's Developer Center) with
`http://localhost:4100/api/v1/integrations/oauth/<jira|monday>/callback` as its callback URL, and its
client ID and secret go in `.env` as `AMBIENT_JIRA_CLIENT_ID`/`AMBIENT_JIRA_CLIENT_SECRET` and
`AMBIENT_MONDAY_CLIENT_ID`/`AMBIENT_MONDAY_CLIENT_SECRET`, which the dashboard and the worker both read.
`spec/pms-integration.md` lists the scopes each app needs. Each connection can also give every
repository a Jira project or monday.com board of its own, in push mode ("A project for each
repository" on that page); on Jira that needs the person who connected it to be a Jira administrator.

Jira and monday.com reach the local dashboard's webhook route through an ngrok tunnel. Set
`AMBIENT_WEBHOOK_URL` in `.env` to your ngrok account's domain (`https://<name>.ngrok-free.dev`, shown
at dashboard.ngrok.com), have run `ngrok config add-authtoken` once, and `pnpm service start` adds a
`tunnel` part that runs at login like the rest. Its policy (`deploy/ngrok-webhooks.yml`) lets through
only `POST /api/v1/integrations/<connection>`; every other request is refused at ngrok's edge, since
the dashboard's sign-in is a development stub. Connecting a monday.com board registers its webhooks at
that address, and connecting Jira shows it for the admin webhook. While the Mac sleeps deliveries are
missed, and polling brings those changes in later.

`start` also puts an icon in the menu bar, built on the spot from `deploy/menu-bar.swift` (it needs
the Xcode Command Line Tools). Its menu opens the dashboard, shows each part's state from
`pnpm service status --json`, and restarts the services or opens their logs. The icon turns into a
warning, and a notification says what is wrong, while something is down or work stops reaching the
dashboard: Claude Code hook events stuck on this machine, the forwarder failing, or anything the
worker set aside after five failed tries. Each connected Jira or monday.com gets a row too, read from
the worker's metrics (which the service serves on :9465 unless the settings name another
`AMBIENT_WORKER_METRICS_PORT`): red while a credential fails, an event was set aside, webhooks have
gone silent while polling still finds changes, or monday.com's calls for the day are spent. `pnpm service stop menu` removes just the icon, and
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
deploy/smoke.sh                                                  # with the stub: a call is tracked, and a session naming a Jira issue is linked in the fake Jira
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
| Worker | `AMBIENT_WORKER_METRICS_PORT=9465` | Calls by outcome; how many records are waiting and how old the oldest is; dead letters; summarizer requests, latency, tokens and cost; routed and overhead cost; the kill switch; Jira and monday.com connections by state, calls to them, their events, links made and written, and what is left of their budget |

Both serve `/metrics` in the Prometheus text format. `deploy/prometheus/alerts.yml` holds the alerts,
and `promtool test rules alerts.test.yml` in that directory checks the integration alerts fire when they should.

### Kill switch

```sh
pnpm kill-switch on      # in Compose: docker compose exec worker sh /deploy/with-secrets.sh pnpm kill-switch on
pnpm kill-switch         # shows where it stands
pnpm kill-switch off
```

While it is on, model traffic is untouched and every call is still recorded with its tokens and
cost, but nothing else happens: no sessions, tasks, status changes, summaries or stored bodies. Work
done meanwhile never becomes tasks, and the dashboard says that tracking is paused.

See [`AGENTS.md`](AGENTS.md) for the layout, commands and invariants.
