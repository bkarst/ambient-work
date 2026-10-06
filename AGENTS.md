# Ambient Work

A LiteLLM-based router that turns coding-agent traffic into tasks on a Kanban board.
The product spec is `spec/ambient-work-spec.md`; code comments cite its sections.

## Layout

| Path | What |
| --- | --- |
| `router/` | Python. The LiteLLM custom callback (`ambient_work_callback/`), dev proxy config, a stub model provider |
| `services/worker/` | TypeScript. Consumes call records from a Redis Stream: harness adapters, turns, signals, task engine, status rules, summarizer |
| `packages/db/` | Drizzle schema, migrations, seed. The schema is the contract between worker and web |
| `apps/web/` | Next.js dashboard and REST API (has its own `AGENTS.md`; read the bundled Next docs before editing) |

Data flow: harness → LiteLLM proxy → callback → Redis Stream `ambient:calls` → worker → Postgres → web (live over SSE via Postgres NOTIFY).

## Commands

```sh
pnpm install && (cd router && uv sync --extra proxy)
pnpm db:migrate && pnpm db:seed     # db:reset empties and reseeds (localhost only)
pnpm dev:web                        # http://localhost:3000
pnpm dev:worker
pnpm replay [scenario…] [--pace ms] # scripted sessions onto the stream; no model calls
router/dev-proxy.sh                 # LiteLLM + stub provider on :4000; nothing is billed
MODE=subscription router/dev-proxy.sh   # real providers on each harness's own plan login (see README)
MODE=api router/dev-proxy.sh            # real providers on API keys; muse-* is routed with MUSE_API_KEY
pnpm replay --via-proxy http://localhost:4000   # same sessions through the real proxy
pnpm test && pnpm typecheck && (cd router && uv run pytest)
```

Worker tests need a local Postgres database `ambient_work_test` (override with `TEST_DATABASE_URL`).

## Rules that are easy to break

- **The callback fails open.** Nothing in `router/ambient_work_callback` may raise into, or wait on, a model request. On the request path it only enqueues references.
- **Env names are prefixed `AMBIENT_`.** LiteLLM loads the repo `.env` too and treats a bare `DATABASE_URL` as its own database.
- **The call record is a two-sided contract**: `router/ambient_work_callback/record.py` and `services/worker/src/record.ts` change together.
- **The engine is idempotent on LiteLLM's call id** and serialized per session. Keep new writes inside `processCall`'s transaction.
- **Status only moves on evidence.** `status.ts` is a pure function of a task's signals; a user's manual move locks the field (`fieldLocks`) and automation must respect it.
- **Every web read and write goes through `lib/queries.ts` / `lib/mutations.ts`**, which scope to the viewer's teams. Server actions and route handlers never touch tables directly.
- **Client components import from `@ambient/db/constants`**, never `@ambient/db` (that pulls the database driver into the browser bundle).
- **Harness wire formats drift.** `services/worker/src/replay/sim.ts` mirrors sessions captured from Claude Code 2.1.290, Codex 0.157 and OpenCode 1.18.34; when a release changes the shape, capture a real session first, then update the adapter and the simulator together.
- **Codex on a ChatGPT login goes through the `/codex` pass-through route**, not `/v1/responses`. LiteLLM does not parse or price that route, so the callback rebuilds the response and usage from the raw event stream.
- **OpenCode results carry no exit code**, and it speaks all three wire formats depending on its provider block. Its adapter marks unflagged tool results as unknown, so `signals.ts` accepts a test pass, commit, push or merge only on what the output shows. Do not turn "no error flag" into success.
- Dashboard sign-in is a development stub (`AUTH_MODE=dev`, seeded users). It is off in production builds; SSO is not built.
