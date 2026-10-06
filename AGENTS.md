# Ambient Work

A LiteLLM-based router that turns coding-agent traffic into tasks on a Kanban board.
The product spec is `spec/ambient-work-spec.md`; code comments cite its sections.

## Layout

| Path | What |
| --- | --- |
| `router/` | Python. The LiteLLM custom callback (`ambient_work_callback/`), dev proxy config, a stub model provider |
| `services/worker/` | TypeScript. Consumes call records from a Redis Stream: harness adapters, turns, signals, the engine (`engine.ts` runs one call through its steps; `segmentation.ts` picks the task, `same-task.ts` asks the model whether a prompt continues it), status rules, summarizer, the product's own model calls (`model.ts`), payload storage (`storage.ts`, `payload-crypto.ts`, `payload-delta.ts`, `payload-vault.ts`), retention, metrics |
| `packages/db/` | Drizzle schema, migrations, seed. The schema is the contract between worker and web |
| `packages/redaction/` | The redaction rules and their test vectors, as data. Loaded by both the callback and the worker |
| `apps/web/` | Next.js dashboard and REST API (has its own `AGENTS.md`; read the bundled Next docs before editing) |
| `installer/` | `connect.py`, the install command developers run: one dependency-free Python 3 file the dashboard serves at `/install/connect.py`. It must keep running on Python 3.8 with the standard library only |
| `compose.yaml` (+ `.api`, `.stub`), `Dockerfile`, `router/Dockerfile`, `deploy/` | The stack as containers, the Prometheus config and alert rules, and a smoke test |

Data flow: harness → LiteLLM proxy → callback → Redis Stream `ambient:calls` → worker → Postgres → web (live over SSE via Postgres NOTIFY).

## Commands

```sh
pnpm install && (cd router && uv sync --extra proxy --extra s3)
pnpm db:migrate && pnpm db:seed     # db:reset empties and reseeds (localhost only)
pnpm dev:web                        # http://localhost:4100
pnpm dev:worker
pnpm replay [scenario…] [--pace ms] # scripted sessions onto the stream; no model calls
router/dev-proxy.sh                 # LiteLLM + stub provider on :4000; nothing is billed
MODE=subscription router/dev-proxy.sh   # real providers on each harness's own plan login (see README)
MODE=api router/dev-proxy.sh            # real providers on API keys; muse-* is routed with MUSE_API_KEY, openrouter/* with OPEN_ROUTER_API_KEY
pnpm replay --via-proxy http://localhost:4000   # same sessions through the real proxy
pnpm test && pnpm typecheck && (cd router && uv run pytest)   # pnpm test runs the worker's and the dashboard's tests
python3 -m unittest discover installer/tests   # the install command, against a made-up home directory
pnpm kill-switch [on|off]           # cost capture only: no sessions, tasks, summaries or stored bodies
docker compose -f compose.yaml -f compose.stub.yaml up --build && deploy/smoke.sh   # the whole stack on a stub provider
```

Worker tests need a local Postgres database `ambient_work_test` (override with `TEST_DATABASE_URL`). The bucket test runs only when `TEST_S3_ENDPOINT` names an S3-compatible server, such as `cd router && uv run moto_server -p 4566`.
`.github/workflows/ci.yml` runs the type check, the web lint and both test suites on every push to `main` and every pull request.

## Rules that are easy to break

- **The callback fails open.** Nothing in `router/ambient_work_callback` may raise into, or wait on, a model request. On the request path it only enqueues references.
- **Env names are prefixed `AMBIENT_`.** LiteLLM loads the repo `.env` too and treats a bare `DATABASE_URL` or `AWS_*` as its own. The worker reads the environment in one place, `services/worker/src/config.ts`, and the callback in `ambient_work_callback/settings.py`; nothing else touches it. (`AUTH_MODE`, the dashboard's, is the one name still unprefixed.)
- **Privacy fails closed, tracking fails open.** The callback masks secrets and drops LiteLLM's own `litellm_*` additions before a body is stored or queued; a body it cannot check is withheld and the call is still counted.
- **The callback only stages bodies; the worker stores them.** Staged copies (`staging/<day>/`) are whole and short-lived. The durable payload (`payloads/<org>/<day>/`) holds only what the call added to its agent's conversation, sealed with the org's key. `processCall` records the payload's pointer inside its transaction; `processAndStore` writes the object after the commit, so a slow bucket never holds a session's lock, and a redelivery that finds the pointer without the object stores the bodies whole. Read a stored payload through `PayloadVault`, never from the file directly.
- **One decision says whether a call continues the last one.** `advance` in `turns.ts` makes it; `deltaPayload` only acts on it. The session keeps one position per agent (`high_water`), which holds both how far the conversation is parsed and what the next payload continues. Do not add a second check.
- **Retention is by data class** (`retention.ts`): payload objects and the prompt and reply text on `turn` go after the org's payload retention, `call` rows after its metadata retention, and derived data stays with the task. New columns that hold raw content belong in the first group.
- **What counts as a secret is defined once**, in `packages/redaction/rules.json`. `router/ambient_work_callback/redact.py` and `services/worker/src/redact.ts` are two small engines over that file, and both test suites run `packages/redaction/vectors.json`. Change a rule there, never in code. Inputs in the vectors are split into parts so no file holds a string a secret scanner would flag; keep new test secrets that way.
- **LiteLLM is pinned to the range the callback is tested against.** `router/pyproject.toml` and `SUPPORTED_LITELLM` in `ambient_work_callback/metrics.py` name the same range, and a test holds them together. The callback reads LiteLLM internals, so capture real sessions on a new release before widening it.
- **The kill switch stops everything but cost capture.** With `org.kill_switch` on, `processCall` records the call row and returns before any body is parsed or stored, and the summarizer skips the org. Anything new that acts on traffic has to sit behind the same check.
- **Plan users have no key of their own.** They all send the org's enrollment token (LiteLLM user `ambient-work-enrollment`; `sk-dev-enroll` in development) and the engine identifies each by the provider account their harness reports (`provider_account`). That ID is self-reported: it may decide whose a call is, never whether a call is allowed. Never tie the shared LiteLLM user itself to a person.
- **Never run the install command against a real home directory in a test.** `connect.py` rewrites `~/.claude/settings.json` and `~/.codex/config.toml`; tests pass `--home` a temporary directory.
- **A deployment may have no org yet.** The dashboard sends everything to `/welcome` and the worker waits, so that early call records stay on the stream. Code that runs at start must not assume an org exists.
- **The call record is a two-sided contract**: `router/ambient_work_callback/record.py` and `services/worker/src/record.ts` change together.
- **The engine is idempotent on LiteLLM's call id** and serialized per session. Keep new writes inside `processCall`'s transaction.
- **The product's own model calls are overhead, never work.** The summarizer tags its requests and calls under the system key (LiteLLM user `ambient-work-system`); the engine records such a call with `call.overhead` set and stops, so it never becomes a session, turn or task. The tag without the system key is ignored, since any caller could send it.
- **A project gets its board on its own.** When a known person's session opens a task in a repository no `team_repo` row maps, `teamForProject` in `segmentation.ts` creates the team (named after the repository, prefix from its name), maps the repository and makes that person its admin. Nobody configures projects by hand; `team_repo` is still the one source of truth, filled in automatically. Unattributed traffic never opens a board: it waits for its person.
- **A prompt's meaning decides its task, not the clock.** `same-task.ts` asks the summarizer model whether a new prompt continues the session's current task, before the call's transaction so the question never holds a session's lock; prompts under six words continue without asking. The branch-and-30-minute rules in `assignTask` are the fallback for when there is no model, the org is paused or the model fails, not a second opinion.
- **Status only moves on evidence.** `status.ts` is a pure function of a task's signals; a user's manual move locks the field (`fieldLocks`) and automation must respect it.
- **Every web read and write goes through `lib/queries.ts` / `lib/mutations.ts`** (and `lib/settings-queries.ts` / `lib/settings-mutations.ts` for Settings), which scope to what the viewer may see or administer. Server actions and route handlers never touch tables directly. `apps/web/test` checks who may change what; add a case there with every new settings mutation.
- **A value a server component uses cannot come from a `"use client"` file.** It arrives as a reference, not the value, and the type checker does not notice. Shared class names live in `lib/form-styles.ts` for that reason.
- **Client components import from `@ambient/db/constants`**, never `@ambient/db` (that pulls the database driver into the browser bundle).
- **Harness wire formats drift.** `services/worker/src/replay/sim.ts` mirrors sessions captured from Claude Code 2.1.290 and 2.1.291, Codex 0.157 and 0.160.1 and OpenCode 1.18.34; when a release changes the shape, capture a real session first, then update the adapter and the simulator together.
- **Claude Code continues conversations server-side.** From 2.1.291 a session's second request onward carries `thread: {type: "continue", previous_message_id}` and only the new messages (beta `message-threads-2026-08-12`). LiteLLM forwards only the `/v1/messages` fields it knows, so `ambient_work_callback/passthrough_params.py` adds `thread` and `diagnostics` to its allow-list when the proxy starts; without it every turn reaches Anthropic as a fresh one-message conversation. The worker already treats such a request as a delta, so its payload stays as sent. When a harness starts sending a new top-level field, add it there.
- **Codex on a ChatGPT login goes through the `/codex` pass-through route**, not `/v1/responses`. LiteLLM does not parse or price that route, so the callback rebuilds the response and usage from the raw event stream. The route forwards the caller's headers upstream, so its config overwrites `x-litellm-api-key`; keep that override.
- **OpenCode results carry no exit code**, and it speaks all three wire formats depending on its provider block. Its adapter marks unflagged tool results as unknown, so `signals.ts` accepts a test pass, commit, push or merge only on what the output shows. Do not turn "no error flag" into success.
- **Pass-through failures arrive through a different hook.** LiteLLM reports an upstream error on a pass-through route only to `async_post_call_failure_hook`, so the callback implements it for those routes and leaves its own routes to `async_log_failure_event`.
- Dashboard sign-in is a development stub (`AUTH_MODE=dev`, seeded users). It is off in production builds; SSO is not built.
