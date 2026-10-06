# Ambient Work — Product Spec

Oct 5, 2026 · @Benjamin

## Summary and goals

Ambient Work is built on a LiteLLM-based router that sits between coding agents and model providers. Six harnesses are named as compatible: Claude Code, Codex, OpenCode, Muse Code, Grok Build and GitHub Copilot; any other harness that accepts a custom base URL is tracked through a fallback. It turns their traffic into tasks with a title, description and status, and shows those tasks on a Kanban board where teams also plan work. Agents need no changes beyond pointing at the router's URL, and people sign in once through company SSO.

**Problem.** Teams running several coding agents can see token spend per API key, but not what the work was or how far it got. Planning lives in a separate tracker that never learns what the agents actually did.

**Goals**

1. Create and maintain a task record for agent work from routed traffic alone: title, description and status (In progress, Tested, Completed, Deployed).
2. Attribute tokens and cost to each task, user, team and org, reconciled to what providers actually bill.
3. Show tasks on a Kanban board whose visibility follows org and team membership.
4. Let users plan tasks on the board (a Planned column ahead of In progress) and link agent work to them.
5. Add no noticeable latency, and never fail or delay a model request because tracking failed.

**Non-goals for v1**

- Replacing Jira or Linear as the system of record. Two-way sync is a later integration.
- Choosing models by prompt difficulty. The router forwards to the model the harness asks for, with LiteLLM's standard fallbacks and load balancing.
- Judging code quality or reviewing changes.
- Harnesses that cannot be pointed at a custom base URL. Whether Muse Code can be is an open question (see Risks and open questions).

## Implementation status

As of Oct 5, 2026 a first vertical slice runs end to end on one machine: a LiteLLM callback captures calls, a worker turns them into tasks with evidence-based status, and a Next.js dashboard shows them live. A real Claude Code session and a real Codex session, each on a subscription sign-in, have gone through it, and on Oct 6 so did three real OpenCode sessions on an API-key model. Nothing is deployed, and no rollout gate has been assessed.

| Area | Status | Built | Not built yet |
| --- | --- | --- | --- |
| Capture callback | Built | Fail-open `CustomLogger` that only enqueues on the request path; Redis Stream; disk buffer when Redis is down; drop counts; credentials never leave the proxy; gzip payload files on local disk | Encrypted object storage with per-org keys; Prometheus metrics; a load test at 100 calls a second |
| Harness adapters | Built | Claude Code (verified against 2.1.290), Codex (verified against 0.157), OpenCode (verified against 1.18.34 on all three wire formats), fingerprint fallback for other harnesses | Adapters for Muse Code, Grok Build and GitHub Copilot, the other three named harnesses (no session of any has been captured); hooks, OpenTelemetry ingest, MCP pinning, weekly compatibility CI |
| Sessions, turns and signals | Built | Per-agent high-water mark; subagent roll-up; auxiliary classification; signals for test runs, edits, commits, pushes, PRs and configured deploy commands | Storing only the messages new since the previous call; subagents and auxiliary calls have been seen on real traffic only from OpenCode, and compaction from no harness |
| Task segmentation | Partly | Explicit key (header, branch name, prompt); same branch; 30-minute gap; resume by branch within 7 days; Questions; follow-up task after Deployed | Embedding similarity; summarizer `is_new_task`; link suggestions; org-configurable thresholds |
| Summarization | Partly | Capped digest; schema validation; one retry; edits win and become suggestions; 5-minute debounce; overhead recorded per summary | Has only run against a mocked model; batch path; overhead cap; keyword matching to planned tasks |
| Status model | Built for transcript evidence | Status derived purely from signals; partial and untested badges; manual lock and Resume auto; both loops back; Deployed terminal | GitHub evidence (CI, PR merge, deployments); resuming on an external signal; summarizer proposals |
| Dashboard | Partly | Board (drag, filters, Plan task, live updates), task panel, Home, Planning; light and dark themes | Insights, Setup, Settings, command palette, notifications, list view and CSV, merge, split, archive, swimlanes, Draft with AI |
| Planning and linking | Partly | Planned tasks with team keys, acceptance criteria and a ready check; linking by key; copyable start commands | MCP server; "Is this PAY-142?" suggestions; rank by drag; CSV import |
| Access control | Partly | Org, team and role model; every read and write scoped to the viewer's teams; private tasks; prompt visibility levels with prompt views audited; manual status changes audited | SSO, SCIM, the token helper; Postgres row-level security policies (`org_id` is on every table but not yet enforced by the database); key management |
| REST API | Partly | Tasks: list, plan, read, edit, move, resume auto; server-sent events stream | Sessions, teams, memberships and usage endpoints; personal access tokens and scopes |
| Billing | Not started | Estimated cost per call, exact rollups per task and per contributor | Billing containers, reconciliation, allocation, exports, budgets |
| Integrations | Not started | | GitHub app, hook and OTLP endpoints, outbound webhooks, Slack |
| Privacy and retention | Partly | Credential headers dropped at capture; a no-storage path that carries bodies inline on the queue | Redaction, retention jobs, encryption at rest, deletion and export |
| Testing | Partly | Unit and contract tests; replay tests whose simulator mirrors captured Claude Code, Codex and OpenCode sessions (122 tests in total) | Labeled evaluation set, load, failure injection, security, billing and dashboard end-to-end layers |
| Packaging | Not started | Runs locally from the repository | Helm chart, Docker Compose file, pinned LiteLLM version range |

**Verified so far**

- **Capture spike.** Through a real LiteLLM proxy and a stub provider, the callback received full request bodies, headers, identity, tokens and cost on `/v1/messages` and `/v1/responses`, streaming and non-streaming.
- **Claude Code on a Claude plan.** One real session became one task that moved to Tested on its test run. Tracked cost was $0.1784 against $0.178367 reported by Claude Code.
- **Codex on a ChatGPT sign-in.** One real session became one task that moved to Tested. Tracked input plus output tokens were 17,788, exactly what Codex reported.
- **OpenCode on an API-key model.** Three real OpenCode 1.18.34 sessions on `muse-spark-1.3-contributor`, one per wire format (`/v1/responses`, `/v1/messages`, `/v1/chat/completions`), each became one task with two turns, with the subagent's child session and the title call rolled in. Tracked input, output and cache-read tokens for the main session equal what OpenCode recorded on all three (for example 17,371, 5,330 and 299,514 on `/v1/responses`).
- **Permissions.** Checked over the REST API as three users: a member of another team gets 404, a member cannot move someone else's card, and live events reach only the right team.
- **Board freshness.** A task write appears on an open board in about 100 ms in Chrome on a production build, against a 5-second target.

**Where the implementation departs from this spec**

- The `user` entity is stored as `app_user`, because `user` is reserved in Postgres. The repository-to-team map is its own table, `team_repo`.
- `turn` keeps the prompt text alongside the prompt pointer. It is raw-payload class data and must follow payload retention once retention jobs exist.
- Environment variables are prefixed `AMBIENT_`. LiteLLM loads the same `.env` file and treats a bare `DATABASE_URL` as its own database.
- Payloads are stored whole per call, on local disk and unencrypted. The "only messages new since the previous call" rule is not applied yet.
- Local development ran on Postgres 14. Nothing used so far needs 15.
- Real-traffic tests that need an API-key model use a free OpenRouter model first, named by `OPEN_ROUTER_MODEL_STRING` (currently `nvidia/nemotron-3.5-lightning:free`) with `OPEN_ROUTER_API_KEY`. Meta's `muse-spark-1.3-contributor` (`MUSE_API_KEY`) is the backup (decided Oct 6, 2026). The dev proxy config routes only `muse-*` so far; an OpenRouter route is not wired, and the OpenCode sessions above ran on the Muse model before this decision.
- Jev, the decision model named under Testing strategy, is not in use for now (decided Oct 6, 2026). Nothing built depends on it, and its mentions there are deferred.

## Users and key scenarios

Three roles use the product; developers create most of the data without doing anything, and leads and admins mostly read and configure.

| Persona | What they need |
| --- | --- |
| Developer | Their agent work tracked automatically; plan and start tasks; correct a wrong title or status in one action |
| Team lead | The team board: what is in flight, what shipped, where tokens and cost go per task |
| Org admin | Orgs, teams, members, keys, provider credentials, retention and privacy settings |

**Scenarios v1 must support**

1. **Auto-tracked task.** A developer asks Claude Code, through the router, to fix a flaky login test. A card titled "Fix flaky login test" appears under In progress on their team board within about a minute. It moves to Tested when the suite passes, Completed when the change is committed and a PR is opened, and Deployed when the PR merges and the deploy succeeds.
2. **Planned, then executed.** A lead creates "Add rate limiting to upload API" in Planned and assigns it. The developer starts Codex on it; the session links to the card, which moves to In progress.
3. **Correction.** A card lands in the wrong column or gets a vague title. The developer drags or edits it, and the router stops overriding that field.
4. **Cost review.** A lead filters the board by repository and sorts by cost to see which tasks consumed the most tokens this week.
5. **Onboarding.** An admin creates a team, maps it to an identity-provider group and issues keys. New members see that team's board and nothing else in the org.

## System architecture

The router is LiteLLM plus one custom callback. Parsing, task logic and the dashboard run as separate services that can fail without affecting model calls.

&#91;embedded content: system architecture · request path on top, tracking below\]

Requests cross the top row and are never held for tracking. Everything below the queue works on copies of finished calls, plus hook, telemetry and GitHub events from the ingest API.

**Key decisions**

- **LiteLLM as ingress.** It already serves `/v1/messages` for Claude Code and `/v1/responses` for Codex, issues virtual keys and tracks spend per key, user and team ([Claude Code setup](https://docs.litellm.ai/docs/tutorials/claude_responses_api), [Codex setup](https://docs.litellm.ai/docs/proxy/client_setup/codex_cli)).
- **Self-hosted first.** All components deploy into the customer's cloud from one Helm chart.
- **A queue between capture and processing.** Redis Streams in v1, with Kafka as an option above the v1 design point.
- **The summarizer is a LiteLLM client.** It calls a small model through the same proxy with a system key, so its cost lands in the same ledger, labeled as overhead.

## Harness integrations

The compatible harnesses are Claude Code, Codex, OpenCode, Muse Code, Grok Build and GitHub Copilot. The first three have adapters verified against real sessions; Muse Code, Grok Build and GitHub Copilot are not built, and their rows below hold only what their documentation says until a session of each is captured. Each harness connects by pointing its base URL at the router and authenticating with a per-user LiteLLM virtual key. The router identifies the harness and session from headers the harness already sends, so no plugin is required for basic tracking.

| Harness | API format and route | Configuration | Session identifier | Optional enrichment |
| --- | --- | --- | --- | --- |
| [Claude Code](https://code.claude.com/docs/en/llm-gateway-protocol) | Anthropic Messages, `/v1/messages` | `ANTHROPIC_BASE_URL` = router URL and `apiKeyHelper` = the token helper, pushed through managed settings | `x-claude-code-session-id`; `x-claude-code-agent-id` and `x-claude-code-parent-agent-id` on subagent calls | HTTP hooks; [OpenTelemetry export](https://code.claude.com/docs/en/monitoring-usage) with a per-prompt `prompt.id` |
| [Codex CLI and desktop app](https://docs.litellm.ai/docs/proxy/client_setup/codex_cli) | OpenAI Responses, `/v1/responses` | Provider block in user-level `~/.codex/config.toml`: `base_url` = router URL + `/v1`, `wire_api = "responses"`, and an auth command that calls the token helper | `session_id` (or `thread_id`) inside the JSON `x-codex-turn-metadata` header; 0.157 repeats both in `session-id` and `thread-id` headers and in the body's `client_metadata` | [Lifecycle hooks](https://developers.openai.com/codex/config-reference), `notify` on turn completion, `[otel]` export |
| [OpenCode](https://github.com/anomalyco/opencode) | Whichever its provider block speaks: `/v1/responses` (its OpenAI-style providers), `/v1/messages` (`@ai-sdk/anthropic`) or `/v1/chat/completions` (`@ai-sdk/openai-compatible`) | A provider entry in `opencode.json` with `options.baseURL` = router URL + `/v1` and `options.apiKey` = the caller's key | `x-opencode-session-id`; a subagent is a child session that also sends `x-opencode-parent-session-id` | None used yet (it has plugins and an MCP client) |
| [Muse Code](https://dev.meta.ai/docs/coding-agents) (`muse`, Meta's terminal agent) | Not documented; Meta's API serves all three formats | Not documented: it "needs no provider config", and no base URL setting is described | Not captured | Not captured |
| [Grok Build](https://docs.x.ai/build/overview) (`grok`, xAI's terminal agent) | OpenAI-compatible; the exact route depends on the model entry's `api_backend` | A `[model.<name>]` entry in `~/.grok/config.toml` with `base_url` = router URL + `/v1` and `env_key` naming the variable that holds the caller's key ([custom models](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/11-custom-models.md)) | Not captured | Not captured |
| GitHub Copilot, with its own-model (BYOK) setting only: [Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/use-byok-models) and Copilot Chat in VS Code | CLI: `/v1/chat/completions` (provider type `openai`) or `/v1/messages` (`anthropic`). VS Code: Chat Completions, Responses or Messages, chosen per model | CLI: `COPILOT_PROVIDER_BASE_URL` = router URL, `COPILOT_PROVIDER_TYPE` and `COPILOT_PROVIDER_API_KEY` = the caller's key. VS Code 1.122+: a Custom Endpoint provider entry pointing at the router | Not captured | Not captured |
| Other harnesses | `/v1/chat/completions`, `/v1/responses` or `/v1/messages` | Custom base URL + a token from the helper, or a service key | None standard; fingerprint fallback (below) | The router's MCP server |

**Requirements**

1. Harness support is a pluggable adapter. Each adapter declares how to detect the harness (route, user agent, header presence), how to read session and agent IDs, and how to parse tool calls and results out of the request body.
2. When no session header exists, the adapter derives a fingerprint from the virtual key, a hash of the system prompt and a hash of the first user message. Harnesses resend the conversation on every call, so this stays stable across a session. Sessions found this way are marked "inferred".
3. A named harness counts as supported once a real session of it has been captured through the router and its adapter and simulator mirror that capture. Until then its traffic is tracked by the fingerprint fallback and labeled "Other". Sections that name only Claude Code and Codex (start buttons, sign-in, hooks and telemetry) extend to each further harness as its adapter lands.
4. Users can pin work to a planned task explicitly: a task key in the branch name, a call to the router's MCP tool, or for Claude Code an `x-task-id` header set through `ANTHROPIC_CUSTOM_HEADERS`.

**Constraints found in research**

- Codex ignores `model_provider`, `model_providers`, `notify` and `otel` in a project-level `.codex/config.toml` ([config reference](https://developers.openai.com/codex/config-advanced)). The provider block must ship in user-level config, through dotfiles, device management or a launcher wrapper.
- Claude Code relies on the gateway forwarding `anthropic-beta`, `anthropic-version` and body fields such as `cache_control` and `output_config` unchanged. v1 sends Claude Code traffic only to Anthropic-format upstreams (Anthropic API, Bedrock, Vertex). Translating it to other providers is known to fail on fields like `output_config` ([LiteLLM issue](https://github.com/BerriAI/litellm/issues/22963)).
- The router must stream responses without buffering and pass through keep-alive pings, or Claude Code aborts long thinking pauses.
- GitHub Copilot reaches the router only when a developer selects their own model provider. Work on Copilot's GitHub-hosted models, inline suggestions and next-edit suggestions go to GitHub's backend and are not tracked, and a developer on the router pays through the router's provider key, not the Copilot seat. Copilot's cloud coding agent has not been checked.

**Subscription sign-ins (tested Oct 2026)**

Both harnesses can run through the router while billed to the developer's own plan instead of an API key. The router forwards the harness's provider login upstream and identifies the caller from a separate `x-litellm-api-key` header.

| Harness | Harness configuration | Router side |
| --- | --- | --- |
| Claude Code on a Claude plan | `ANTHROPIC_BASE_URL` = router URL and `ANTHROPIC_CUSTOM_HEADERS` = `x-litellm-api-key: Bearer <key>`. No `apiKeyHelper`, `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_API_KEY`: any of them replaces the plan login | `forward_client_headers_to_llm_api: true` on the normal `/v1/messages` route; LiteLLM forwards the OAuth token and prices the call ([LiteLLM tutorial](https://docs.litellm.ai/docs/tutorials/claude_code_max_subscription)) |
| Codex on a ChatGPT sign-in | Provider block with `base_url` = router URL + `/codex`, `wire_api = "responses"`, `requires_openai_auth = true` and `http_headers` carrying `x-litellm-api-key` | A LiteLLM pass-through endpoint from `/codex` to `https://chatgpt.com/backend-api/codex` with header forwarding. The normal `/v1/responses` route drops the caller's `Authorization` header, so it cannot carry this traffic |

Limits of this path:

- The caller's key is a static header value, so the short-lived token helper cannot be used (see Sign-in and onboarding).
- The Codex pass-through forwards every request header upstream, including `x-litellm-api-key`. The router must strip it before a real deployment.
- LiteLLM neither parses nor prices pass-through traffic. The callback rebuilds the response and token usage from the raw event stream and applies list prices itself. It also skips pass-through requests that are not model calls, such as Codex listing models.
- Prompt-cache reads through the router are confirmed for Codex. For Claude Code the one test session showed cache writes only, which its changing tool list would explain; this needs a comparison against a session without the router.

**Findings from real traffic**

The adapters were first written from documentation and then corrected against captured sessions. The differences that mattered:

- **Claude Code 2.1.290** sends its environment block (working directory, branch) as a `<system-reminder>` in the first user message, not in the system prompt. The first system block is a billing header.
- **Codex 0.157** sends tool definitions as an `additional_tools` input item and instructions as developer messages. The top-level `tools` and `instructions` fields are absent.
- **Codex runs commands by writing JavaScript** for a custom `exec` tool, such as `tools.exec_command({cmd: "pytest -q"})`. The adapter extracts the shell commands from the script.
- **Codex edits files from the shell**, with heredocs and redirects, at least as often as with `apply_patch`. Files written this way count as edit signals; heredoc bodies are not read as commands.
- **Codex exit codes are not guaranteed.** One appears only when the model's script prints it. See Test detection under Status model.
- **Codex sends a `turn_id`** in `client_metadata` that is stable across the calls of one turn. It could give exact turn boundaries without hooks; the worker does not use it yet.
- **LiteLLM hands callbacks a non-dict headers object** on pass-through routes, and a dict on its own routes.
- **OpenCode 1.18.34 never reports an exit code.** A shell result is the command's output and nothing else, and on the Messages format `is_error` is set only when the tool itself threw. The adapter treats an unflagged result as unknown, not as success. See No exit code under Status model.
- **OpenCode names no branch.** Its system prompt ends with an `<env>` block that gives the working directory but not the branch, so the branch is known only once the agent creates or switches one in the session. Branch-name task keys and resume-by-branch do not apply before that.
- **OpenCode's tools are lowercase with camelCase arguments** (`bash`, `edit` with `filePath`, `apply_patch` with `patchText`), and `opencode run` wraps a prompt that contains a space in double quotes, which the adapter removes.
- **OpenCode on Chat Completions got almost no cache reads.** With the same model and prompts, 1 of 17 main calls reported cached tokens on `/v1/chat/completions`, against 26 of 27 on `/v1/responses` and 22 of 25 on `/v1/messages`, and the session cost 2.6 to 4.9 times as much. OpenCode sends a cache key or cache markers only on the other two formats.
- **LiteLLM adds its own fields to the request body it hands the callback** on its native routes (`litellm_metadata`, or `metadata` on Chat Completions, holding the key hash, requester IP and non-credential headers). They are stored with the payload today; nothing reads them.

## Capture pipeline and session resolution

A LiteLLM custom callback copies each finished call onto a queue and returns; all parsing, grouping and summarizing happens in workers off the request path.

1. **Authenticate.** The harness calls the router with a short-lived identity token or a service key. LiteLLM resolves it to a user, team and org, which also drives spend attribution ([LiteLLM RBAC](https://docs.litellm.ai/docs/proxy/access_control)).
2. **Forward.** LiteLLM sends the request to the upstream provider and streams the response back unchanged.
3. **Capture.** A `CustomLogger` implementing `async_log_success_event` and `async_log_failure_event` builds a call record. Model, tokens and cost come from `standard_logging_object`; request headers come from `litellm_params.proxy_server_request.headers` ([pattern used for Codex sessions](https://github.com/BerriAI/litellm/issues/29978)). The record goes onto a Redis Stream; request and response bodies go to encrypted object storage, referenced by call ID.
4. **Resolve the session.** A worker runs the matching harness adapter to get harness, session ID, agent ID and parent agent ID, then upserts the session.
5. **Detect turns.** A call whose newest message is user-written text, not a tool result, starts a new turn. The worker stores that text as the turn's prompt.
6. **Extract signals.** The worker parses tool calls and results added since the session's last processed call: test runs and outcomes, file edits, commits, branches, pushes, PR URLs and deploy commands.
7. **Publish events.** Turn and signal events go to the task engine, which handles segmentation, summaries and status.

**Requirements**

- The callback fails open. It never raises into the request path; if the queue is down it buffers to local disk, then drops and counts what it drops.
- Callback work on the request path stays under 2 ms at p99.
- Records are idempotent on LiteLLM's call ID, so retries and replays never double count.
- Parsing is incremental. Harnesses resend the whole conversation each call, so each session keeps a high-water mark (message count plus a hash of the last message) and only new messages are parsed.
- Subagent calls attach to their parent session through the agent ID headers and roll up into the parent's task by default.
- Auxiliary calls a harness makes on its own (titles, compaction, prompt suggestions) count toward cost but never start turns. Adapters classify them by request shape, such as no tool definitions and a short output limit.
- A pre-build spike confirms the callback receives full bodies and headers on `/v1/messages` and `/v1/responses`, streaming and non-streaming, since LiteLLM serves those routes through different handlers. **Done Oct 2026:** confirmed on both routes. Streamed Anthropic responses reach the callback in OpenAI chat format. Pass-through routes deliver bodies and headers but no parsed response or usage (see Harness integrations).

## Task detection and summarization

A task is one goal a user pursues through an agent. The engine groups turns into tasks, then keeps each task's title and description current with short incremental summaries from a small model.

**Terms**

- **Session**: one harness conversation, keyed by the session ID.
- **Turn**: one user prompt plus the agent work that follows it.
- **Task**: one or more turns toward one goal. A session can hold several tasks when the user switches topics, and a task can span sessions when work resumes later.

**Segmentation**

1. The first turn of a session opens a candidate task.
2. Each later turn either continues the current task or opens a new one. Cheap signals decide first: an explicit task key, the same git branch, a gap under 30 minutes, or embedding similarity to the task above a threshold. Only ambiguous turns go to the summarizer, which returns `is_new_task` with a confidence.
3. A new session attaches to an existing open task when it shares the branch or task key, or closely matches a task by the same user in the same repository from the last 7 days. High confidence attaches automatically; lower confidence shows a suggestion on the card.
4. Turns with no file edits and no commands beyond reading become "Questions". They count toward cost but are hidden from the board by default.

All thresholds above are org-configurable defaults, to be tuned against labeled sessions during the beta.

**Summarization**

- **When.** After a turn ends (a Stop hook, or no calls for 60 seconds), at most once per task every 5 minutes, and immediately when a status signal arrives.
- **Input.** A capped digest of about 1,500 to 3,000 tokens: the current title and description, new user prompts (each cut to 1,000 tokens), the last assistant message (cut), the names of signals since the last summary, and the repository and branch. Never the full transcript.
- **Model.** A small model chosen per org, called through the same LiteLLM proxy under a system key so its cost is tracked as overhead, separate from task cost.
- **Output.** A JSON object validated against the schema below; invalid output is retried once, then the previous summary stays.
- **Edits win.** When a user edits a title or description, that field locks. Later summaries appear as a "suggested update" the user can accept.

| Field | Type | Rule |
| --- | --- | --- |
| `title` | string, 80 characters max | Imperative verb phrase, such as "Fix flaky login test" |
| `description` | string, 400 characters max | Goal, approach and current state, in up to 3 sentences |
| `is_new_task` | boolean + confidence 0 to 1 | Returned only when the engine asks |
| `proposed_status` | enum | Must cite at least one signal for Tested, Completed or Deployed |
| `evidence` | list of signal IDs | Shown on the card as "why this status" |
| `keywords` | up to 8 strings | Used to match planned tasks |

**Cost controls.** Summaries target 2% or less of an org's routed spend (see Non-functional requirements). Backfills and re-summarization of closed tasks go through a provider batch API where available; only active tasks use the real-time path.

## Status model and inference

Status moves forward only on evidence the router can point to, such as a passing test run, a pushed commit or a production deploy, and moves back to In progress when new code edits invalidate that evidence.

&#91;embedded content: task status flow · 5 states, forward on evidence, 2 automatic loops back\]

The summarizer can propose In progress or a new task, but never Tested, Completed or Deployed without a matching signal. Deployed is terminal: new work on a deployed task opens a follow-up task linked to it.

| Status | Entered automatically when | Evidence sources |
| --- | --- | --- |
| Planned | A user creates the task on the board, or an agent calls `create_task` | User, MCP |
| In progress | The first turn of a new automatic task, or the first linked turn of a planned task | Session activity |
| Tested | A recognized test command exits 0 with no failures after the task's last file edit, or CI passes on the task's PR | Tool results in the transcript, tool-use hooks, GitHub checks |
| Completed | Changes are committed and pushed and a PR is opened (default) or merged (team rule); repos without PRs count a push to the default branch | Git and `gh` output in the transcript, GitHub webhooks |
| Deployed | A successful GitHub deployment status in the configured production environment includes the task's commit, or a configured deploy command succeeds in-session | GitHub, transcript |

**Rules**

- **Precedence.** A user's manual move beats an external system, which beats a transcript rule, which beats a summarizer proposal.
- **Test detection.** Each repo has configurable test command patterns (defaults cover common runners such as pytest, npm test, go test and cargo test). A run limited to a subset, such as a single file or a name filter, counts as partial and shows a "partial tests" badge; teams choose whether partial runs reach Tested.
- **No exit code.** Some harnesses do not report one (see Findings from real traffic). A run then counts as a pass only when its output says so, such as "OK" or "212 passed", and shows no failure. With neither an exit code nor such output, no test signal is recorded. The same holds for git and `gh` steps: a commit, push, PR or merge counts only when its output shows it (the commit line, an accepted ref, the PR URL, "merged"). A deploy command prints nothing that proves success, so without an exit code it is not recorded.
- **Edits from the shell.** Files written by redirection, `tee` or in-place `sed` count as edits, the same as the harness's edit tools. Scratch targets such as `/tmp` and `.log` files do not.
- **Skipped states.** A task can jump ahead, for example from In progress to Completed when work is committed without a test run. The card then shows an "untested" badge instead of being held back.
- **Manual lock.** A drag locks the status. Automatic moves resume only when a user picks "Resume auto", or, if the team allows it, when a later-stage external signal such as a production deploy arrives.

## Kanban dashboard

The board shows one card per task in five columns (Planned, In progress, Tested, Completed, Deployed), scoped to one team by default and updated live as agents work.

| Element | On the card | In the detail panel |
| --- | --- | --- |
| Title and description | Title, first two lines of description | Full text, edit history, suggested updates |
| Assignee | Avatar | Owner, plus every contributor whose sessions linked to it |
| Harness | Icon per harness used | Sessions by harness, with start and end times |
| Repository and branch | Repo name and branch | All branches, commits and PRs, linked out |
| Status source | "Auto" with a confidence dot, or a lock for manual | Activity log: every status change, its source and its evidence |
| Cost | Tokens and dollars, labeled Estimated, Reconciled or Final | Breakdown by model, harness and subagent; summarization overhead shown separately; cost per contributor |
| Activity | Time since last activity | Turn timeline with prompts (when the viewer is permitted) and signals |
| Plan fields | Priority, due date | Acceptance criteria, labels, linked parent task |

**Interactions**

- Dragging a card sets the status manually and locks it. Automatic moves stay off until someone picks "Resume auto", or a later-stage external signal arrives, such as a GitHub deploy, if the team allows that.
- Titles and descriptions edit inline.
- Users can merge two cards that were one task, split a card by choosing turns, reassign, archive and restore.
- Filters: scope (mine, team, org), assignee, repository, harness, label, date range and status source, plus text search.
- Sorting within a column: last activity by default, or cost, or priority in Planned.
- A list view shows the same filtered tasks as rows and exports to CSV. Optional swimlanes group the board by assignee or repository.
- Column headers show task count and total cost.
- Every drag action has a keyboard equivalent; the board meets WCAG 2.2 AA.
- A new team's empty board shows each member's connection status per harness, plus the one-line install command for unmanaged machines.

**Performance.** The board loads in under 2 seconds with 500 visible cards (columns are virtualized). A card reflects a new summary or status within 5 seconds, pushed over a server-sent events stream.

## Dashboard experience

The dashboard shows each person only what their role needs, is useful the first time it opens with nothing to configure, and keeps one calm visual language across seven views plus admin settings.

**Design principles**

1. **Role-aware by default.** Members land on their own work, team leads on their team's board, admins on org health. It is one app; admins see extra areas rather than a separate console.
2. **Useful on day one.** Boards fill from agent traffic before anyone configures anything, and every empty state shows exactly one next step.
3. **Calm, not busy.** Neutral surfaces, one accent color for what is clickable, amber only for what needs attention, and status carried by a card's column rather than by color. A number appears only where it changes a decision.
4. **Details one click away.** Cards show title, owner, evidence and cost; everything else opens in a side panel without leaving the page.
5. **Automation explains itself.** Every automatic title, link or status shows why, with its evidence, and can be undone in one click.
6. **Fast and keyboard-first.** Views load in under 2 seconds, and every action is reachable from the command palette.
7. **Accessible everywhere.** WCAG 2.2 AA, light and dark themes that follow the system setting, layouts that work from laptop to tablet, and read-only phone views for digests and shared task links.

&#91;embedded content: team board wireframe · sidebar, filters, five columns, evidence chips\]

The board carries its meaning in layout: column position is the status, each card's chip is the evidence, and the only accented elements are the current page and the one primary button.

**Navigation and roles.** A left sidebar holds Home, Board, Planning, Insights and Setup for everyone; Settings appears for team and org admins.

| View | Members | Team leads | Org admins |
| --- | --- | --- | --- |
| Home | Default landing; their own work | Their own work | Default landing; adds an org health band |
| Board | Their teams | Their teams; default landing | Every team |
| Task panel | Tasks they can see | Tasks they can see | Every task |
| Planning | Plan and edit | Plan, rank and assign | Every team |
| Insights | Their own usage | Team scope | Org scope |
| Setup | Their own connection | Team rollout | Org rollout |
| Settings | Not shown | Team settings | Org settings |

### Home

**For** everyone. **Answers** what am I working on, what needs me, and what shipped, in about five seconds.

- **Live strip:** the user's sessions running right now, each with its harness, the task it's on and the time since its last step.
- **Needs you:** decisions waiting on the user, such as a suggested link ("Is this PAY-142?"), a suggested title update, a stuck-agent alert, or acceptance criteria the agent believes are met. Each resolves inline with Accept or Dismiss.
- **In flight:** the user's In progress and Tested tasks, most recent activity first.
- **Recently shipped:** Completed and Deployed tasks from the last 7 days.
- **Up next:** a right rail with the user's top planned tasks and their "Start in Claude Code" and "Start in Codex" buttons, plus this week's cost against last week as one number with a sparkline.
- **Org health band (admins):** connection coverage, unattributed activity waiting, reconciliation variance and spend against budget.
- **Empty state:** a connection checklist until a harness is connected; after that, one line saying the first task will appear here once a session starts.

### Team board

**For** members and leads; leads land here. **Answers** where every piece of the team's work stands. Card fields and interactions are specified under Kanban dashboard; this covers layout and feel.

- **Header:** team switcher, filter chips (assignee, repository, harness, label), a Board and List toggle, and Plan task, the only accented control.
- **Columns** show count and total cost. Each card carries one evidence chip, such as "Tests passed", "PR opened" or "Deployed", so the reason for its position shows without opening it.
- **Live movement:** when agent work moves a card, it slides to its new column in 200 ms; with reduced motion on, it simply appears there.
- **Attention without noise:** a stuck agent gets one amber chip and untested work a quiet "Untested" chip; nothing flashes or pulses.
- **Density:** comfortable by default, with a compact toggle for large teams and optional swimlanes by person or repository.
- **Empty state:** each member's connection status and the one-line install command.

### Task panel

**For** anyone who can see the task. **Answers** the whole story of one task. It slides in from the right over any view and has a shareable link.

- **Header:** key, editable title, status with a "why" popover listing its evidence, owner and contributors.
- **Summary:** description, acceptance criteria with suggested ticks, and any pending suggested update.
- **Timeline:** turns and signals in one chronological stream (prompt summaries, test runs and results, commits, PRs, reviews and deploys), each marked with its harness and time. Raw prompts appear only at the team's prompt visibility level.
- **Cost:** tokens and dollars by contributor, model and harness, labeled Estimated, Reconciled or Final.
- **Links:** branches, commits, PRs, deploys and linked sessions, plus a copyable "Resume in Claude Code" or "Resume in Codex" command.
- **Actions:** accept suggestions, unlink a session, split the task by choosing turns in the timeline, merge with another task, archive.

### Planning

**For** leads and members. **Answers** what's next, and is it ready to start?

- **Backlog:** planned tasks on the left, ranked by drag and grouped by priority or parent task.
- **Composer:** on the right, write a task, or paste a goal or spec and choose "Draft with AI". Proposed tasks appear as editable cards with acceptance criteria, and the user accepts all or some.
- **Ready check:** each planned card shows whether it has a repository, an assignee and acceptance criteria, so work only starts when it is ready.
- **Start buttons:** every ready card launches Claude Code or Codex with the task's key, title and criteria.
- **Empty state:** "Plan a task, or paste a goal and let Ambient Work draft them."

### Insights

**For** members (own scope), leads (team) and admins (org). **Answers** where tokens go and what they buy.

- **Headline row:** at most four numbers: tasks deployed, cost per deployed task, summarization overhead, and estimate accuracy against the bill.
- **Charts:** cost over time by team or model, tasks shipped per week, the spread of cost per task, harness and model mix, and the ten most expensive tasks, each linking to its task panel.
- **Controls:** date range, team and repository filters, and an Estimated or Reconciled toggle. Clicking any chart point opens the matching task list, and every view exports to CSV or FOCUS.
- **Guardrail:** no leaderboards ranking individuals. Per-person views are visible only to that person and, where the org enables it, to admins.

### Setup

**For** everyone for their own connection, and admins for rollout. **Answers** am I connected, and is everyone else?

- **Personal:** each harness with live status and last activity, the install command for unmanaged machines, and fixes for common problems.
- **Rollout (admins):** the share of members connected per team, harness and setup path; a list of who hasn't connected; downloadable managed-settings and Codex config bundles; and health checks for hooks, identity sync and the GitHub app.

### Settings

**For** org owners and admins; team admins see their team's subset. Every page opens with defaults filled in and a one-sentence summary of current behavior, such as "Tasks move to Completed when a PR is opened", and previews the effect of a change before it is saved.

- **Teams and members:** identity-provider group mapping, roles, and the repository-to-team map, with suggestions from repositories already seen in traffic.
- **Sign-in:** SSO, SCIM, token lifetime, and token exchange or native JWT mode.
- **Providers and billing:** each team's billing containers and their health, contracted rates, reconciliation variance, subscription policy and cost centers.
- **Policies:** auto-status rules, the Completed definition, prompt visibility, retention, redaction, the summarizer model and the overhead cap.
- **Integrations:** GitHub app, Slack, outbound webhooks and the MCP server.
- **Unattributed queue and audit log.**

### Search and command palette

Pressing Cmd+K (Ctrl+K on Windows and Linux) anywhere jumps to a task by key or title, searches tasks, sessions and repositories, and runs actions such as plan a task, move, assign or switch team.

**Notifications.** An in-app inbox mirrors Home's "Needs you" list. Users can add Slack or email for stuck agents, deploys of their tasks, and a daily or weekly digest; only "Needs you" is on by default.

**Visual language**

| Element | Treatment |
| --- | --- |
| Status | Column position first; a small dot per status in column headers and the task panel (Planned gray, In progress blue, Tested teal, Completed violet, Deployed green) |
| Accent | One color, used only for primary actions, the current page and focus rings |
| Attention | Amber, reserved for stuck agents and decisions waiting on someone |
| Type | One sans-serif family in three sizes (title, body, meta), with tabular figures for numbers and cost |
| Automation | An "Auto" marker with a confidence dot, filled when confident and hollow when not; manual values show a lock |
| Motion | 200 ms transitions for card moves and panel slides; none when reduced motion is on |
| Themes | Light and dark from the start, following the system setting, with contrast checked in both |

## Task planning and linking

Users plan work as cards in the Planned column. Agent work links to a planned card through an explicit key when one is present, and through a one-click suggestion when it is not.

**Planning**

- A planned task has a title (required), description, acceptance criteria as a checklist, assignee, team, repository, priority (P0 to P3), due date, labels and an optional parent task (one level of subtasks).
- Each task gets a short key unique within its team, such as `PAY-142`.
- **Draft with AI.** A user pastes a goal or a spec, and the router proposes a set of tasks with acceptance criteria using the org's planning model. The user edits, then accepts some or all. The call's cost is tracked as planning overhead.
- Planned cards can be reordered by rank, bulk edited and imported from CSV.

**Linking agent work to a plan, in order of precedence**

1. **Explicit key.** The task key appears in the branch name (`pay-142-rate-limit`), in an `x-task-id` header, or in a call to the MCP tool `start_task`.
2. **Start from the card.** A "Start in Claude Code" or "Start in Codex" button copies a launch command whose first prompt contains the key, title and acceptance criteria, so the first turn links itself.
3. **MCP server.** The router serves an MCP endpoint both harnesses can use, with `list_my_tasks`, `get_task`, `start_task`, `update_task` and `create_task`. An agent can pick up the next planned task or post a progress note.
4. **Suggestion.** When a new automatic task's keywords and embedding match an open planned task for the same user or team, its card asks "Is this PAY-142?" and links on one click. Linking happens automatically only above a high confidence threshold and only when the assignee matches.

**After linking**

- The automatic task merges into the planned card. The planned title and description stay as written; the agent's summary appears beneath them as progress notes.
- The card moves from Planned to In progress on the first linked turn.
- The summarizer receives the acceptance criteria and suggests which ones are met, with evidence. Users tick them; the router never ticks them itself.
- Users can unlink a session; the link history stays in the activity log.

## Orgs, teams and access control

The product owns its own org, team and role model for dashboard access, and keeps LiteLLM's teams and keys in sync for routing and spend. In LiteLLM, organizations and org- or team-scoped admin roles require an Enterprise license, while teams are the top-level boundary in open source ([LiteLLM RBAC](https://docs.litellm.ai/docs/proxy/access_control)). Owning the model avoids making that license a prerequisite; when an org has it, the product can map onto LiteLLM organizations directly.

**Hierarchy**

- An **org** contains **teams**; a user can belong to several teams in one org.
- Every task belongs to exactly one team: the team mapped to the repository where the work happened, or the team chosen when it was planned. Work outside any mapped repository goes to the user's default team.
- People authenticate with short-lived identity tokens that resolve to a user and a team (see Sign-in and onboarding), so spend lands on both. CI agents use team service-account keys, and their tasks show "CI" as the assignee.

| Role | Scope | Can |
| --- | --- | --- |
| Org owner | Org | Everything an org admin can, plus SSO, billing, retention policy and deleting the org |
| Org admin | Org | Create teams, manage members and roles, manage provider credentials, see every team's board |
| Team admin | Team | Manage team members and keys, set team rules (auto-status, privacy level), edit any task in the team |
| Member | Team | View the team board, plan and edit tasks, move their own tasks |
| Viewer | Team or org | Read-only access to boards and cost |

**Visibility**

- Members see the boards of their own teams; org admins and org viewers see all teams in the org.
- Each team picks a prompt visibility level: summaries only (default), prompts visible to the task owner, or prompts visible to the whole team.
- A member can mark a task private, which limits it to the member and team admins. Its cost still counts in team totals.
- Org admins can save cross-team boards, such as all Deployed tasks this month across the org.

**Identity and lifecycle**

- Sign-in through OIDC or SAML SSO, with SCIM provisioning and identity-provider groups mapped to teams. Small teams can use email magic links.
- Admins create labeled keys for service accounts and CI; keys show last use and can be revoked in one click. People never create keys.
- Deprovisioning through SCIM disables the user, stops their token refresh, revokes any service keys they own and reassigns their open tasks to the team admin. Past tasks keep their history.
- Moving a user to another team affects future tasks only.
- An audit log records membership and role changes, key creation and revocation, privacy and retention changes, manual status changes and exports.
- Every row carries an `org_id`, enforced with Postgres row-level security, and payload storage uses a separate encryption key per org.

## Sign-in and onboarding

People never handle router keys. On company-managed machines setup takes no steps; elsewhere it takes one command and one browser sign-in, and that single sign-in covers both Claude Code and Codex.

**Identity tokens instead of keys**

- A small token helper, installed with the product, signs the user in through company SSO once, keeps a refresh token in the OS keychain, and returns short-lived access tokens on demand.
- Claude Code calls the helper through its `apiKeyHelper` setting. Codex calls it through its provider auth command, the pattern LiteLLM documents for its own CLI ([Codex setup](https://docs.litellm.ai/docs/proxy/client_setup/codex_cli)).
- The server supports two modes:
  - **Token exchange (default).** The helper trades the identity token with the product's auth service for a short-lived LiteLLM user + team key. This works with open-source LiteLLM.
  - **Native JWT.** LiteLLM validates identity-provider tokens itself and maps claims such as `sub` and `groups` to users and teams. This requires a LiteLLM Enterprise license ([JWT auth](https://docs.litellm.ai/docs/proxy/token_auth)).
- Long-lived keys remain only for service accounts and CI.
- Offboarding is automatic. Once SCIM disables a user, the helper can no longer refresh, and the last token expires within its lifetime (8 hours by default).
- **This design does not fit subscription sign-ins.** In Claude Code an active `apiKeyHelper` replaces the developer's plan login, and that traffic is then billed per token to whoever owns the upstream key ([Claude Code docs](https://code.claude.com/docs/en/llm-gateway)). A developer on a plan has to send their identity in a static custom header instead, which cannot be refreshed. Supporting plans therefore needs a different identity path, such as a long-lived per-user key or the machine certificate below.

**Onboarding paths**

| Path | Who | What the user does | How it works |
| --- | --- | --- | --- |
| Managed, silent sign-in | Employees on company laptops whose identity provider offers device-level single sign-on, such as Okta or Microsoft Entra | Nothing | Device management or Claude Code server-managed settings deliver the router URL, the token helper, and a required plugin carrying the hooks and MCP server. Device management delivers user-level Codex config. The helper gets tokens from the device's existing sign-in |
| Managed, browser fallback | Company laptops without silent sign-in | One browser sign-in on first use | Same delivery; the helper opens the browser once |
| Unmanaged | Contractors and personal laptops | One install command and one browser sign-in | The command writes user-level Claude Code and Codex config, installs the helper and plugin, signs in, and prints the user's team board |
| Machine certificate | Single-user machines where any sign-in is unwanted | Nothing | Device management installs a client certificate. An ingress in front of LiteLLM verifies it, and a custom auth hook maps it to the machine's assigned user. It identifies a machine, not a person |

**What users never decide**

- **Team.** Admins map repositories to teams, and the router uses the repository being worked on. People on several teams never switch keys or pick a team; in native JWT mode the helper can select the team per request with LiteLLM's `x-litellm-team-id` header.
- **Tasks.** Created automatically; planning is optional.
- **Hooks.** Optional and fail-open, so a failing hook never blocks work.

**Keeping traffic on the router.** Claude Code's managed settings restrict which API providers a machine may use and turn off traffic that skips the gateway, so usage can't bypass tracking.

**Hook authentication.** Hooks carry an org-wide token that can only append events. The router accepts hook events only for session IDs it has already seen in authenticated model traffic, so a leaked hook token can't create sessions or read data.

**Setup confirmation.** The dashboard's setup page marks each harness connected when a user's first model call and first hook event arrive, and shows admins who hasn't connected yet.

**Rollout.** Browser sign-in, token exchange and the install command ship in the internal alpha. Silent device sign-in, the required plugin and certificate sign-in follow in the partner beta.

## Task ownership and attribution

Every call is tied to a person automatically, because each token or key resolves to exactly one user and one team; sessions and tasks inherit that identity. The rules below cover the cases where a key alone is not enough.

1. **Calls.** Each call takes its user and team from its identity token or service key. A session takes the user of its first call.
2. **Owner.** An automatic task is owned by the user whose session opened it. A planned task is owned by its assignee; when someone else's session links to it, that person becomes a contributor, not the owner.
3. **Contributors.** Everyone whose sessions link to a task is listed on the card. Cost per contributor is exact, summed from their own calls, not allocated.
4. **CI and service keys.** CI jobs send the person who triggered them in an `x-ambient-work-actor` header, for example the GitHub Actions actor. The router maps it to a user through linked GitHub accounts. Without that header, the team owns the task and the assignee shows as "CI".
5. **GitHub identity.** Users link their GitHub account once, and the router records their verified commit emails. Commits, PRs, reviews and deploys then map to org users, which is what lets PR and deploy signals land on the right person's card.
6. **Nothing is dropped.** Calls from keys with no user, and GitHub events from unknown authors, go to an "Unattributed" queue for team admins. Mapping an identity there re-attributes its past activity.
7. **Shared-key detection.** A personal key used in concurrent sessions from different machines is flagged to admins, since sharing a key breaks per-person attribution.

## Billing alignment and reconciliation

Each team gets its own billing container at every provider, so provider bills already split by team. The router reconciles its estimates against those bills daily, then allocates reconciled cost down to users and tasks.

| Provider | Team billing container | Billed cost source |
| --- | --- | --- |
| Anthropic API | A workspace and API key per team | [Usage and Cost Admin API](https://platform.claude.com/docs/manage-claude/usage-cost-api) cost report, grouped by workspace |
| OpenAI | A project per team | [Costs endpoint](https://platform.openai.com/docs/api-reference/usage/costs_object), grouped by project |
| Amazon Bedrock | An application inference profile per team, with cost allocation tags | AWS Cost and Usage Report |
| Google Vertex | A project per team | Cloud Billing export |
| Azure | A resource per team, with tags | Cost Management export |

**Provisioning**

- Creating a team creates or links its billing container at each enabled provider, automatically where the provider's admin API supports it and by pasted credential otherwise.
- The product registers that credential in LiteLLM as team-scoped model access, so all of the team's traffic bills to its own container. Users never handle provider keys.
- Teams carry a cost center field, copied onto every export.

**Reconciliation**

1. **Estimate.** Each call is priced at the org's contracted rates using LiteLLM's per-deployment pricing overrides ([cost map docs](https://docs.litellm.ai/docs/proxy/custom_model_cost_map)). Setting any override detaches that deployment from the default price table, so every rate, including cache rates, must be set and tested.
2. **Pull.** A daily job fetches billed cost by provider, container, model, day and line item. OpenAI's Costs endpoint is used rather than its Usage API, because OpenAI says only the Costs data reconciles to the invoice.
3. **Allocate.** For each day, container and model, a factor of billed cost divided by estimated cost scales every call's estimate. Team totals then equal the bill exactly; users and tasks receive proportional shares.
4. **Other line items.** Charges with no token mapping, such as server-side tool fees, credits and taxes, are allocated by usage share within the team or kept as labeled team-level lines, per org setting.
5. **Label.** Costs show as Estimated in real time, Reconciled once provider data lands (minutes for Anthropic, often about a day for cloud billing exports), and Final after month close.

**Subscriptions.** Seat-based plans have no per-token bill; on seat-based Claude Enterprise, for example, the cost endpoints report usage credits, not the seat fee ([CloudZero](https://docs.cloudzero.com/docs/connections-anthropic)). Orgs choose between spreading each seat's monthly fee across that user's tasks, or showing list-price value labeled "covered by subscription". In testing, plan traffic through the router was priced at list rates like any other call (by LiteLLM for Claude Code, by the callback for Codex), so the list-price value is available today; the label and the seat-fee option are not built.

**Outputs**

- A variance report per provider and month, alerting when estimated and billed cost differ by more than 5%.
- Monthly chargeback exports per team and cost center in the FOCUS format that FinOps tools read.
- Team budgets and month-end forecasts based on reconciled cost.

**Known gaps.** Anthropic's cost endpoint does not include Priority Tier costs, and the Usage and Cost API is not yet available for Claude Platform on AWS. Those amounts stay at contracted-rate estimates and are labeled as such.

## Data model

All entities live in Postgres with pgvector for embeddings; request and response bodies live in object storage, referenced by pointer. Every table except `org` carries `org_id`.

| Entity | Key fields | Notes |
| --- | --- | --- |
| `org` | name, SSO config, retention days, summarizer and planning models, contracted rates, subscription cost policy | Tenant root |
| `team` | name, key prefix (`PAY`), LiteLLM team ID, IdP group, prompt visibility level, auto-status rules, cost center, mapped repositories | Owns tasks |
| `billing_container` | team, provider, container ID (workspace, project, inference profile), credential reference | One per team per provider |
| `user` | email, name, SCIM ID, LiteLLM user ID, linked GitHub account, verified commit emails, assigned machine certificates | Can belong to many teams |
| `membership` | user, team, role | Role per team; org roles stored on `user` |
| `api_key` | user, team, LiteLLM key alias, harness label, last used, revoked at | Service accounts and CI only; raw key never stored |
| `session` | user, team, harness, external session ID, inferred flag, repo, branch, high-water mark | One harness conversation |
| `call` | LiteLLM call ID, session, user, agent and parent agent IDs, billing container, model, provider, input, output, cache-read and cache-write tokens, estimated cost, reconciled cost, cost state, latency, status, auxiliary flag, payload pointer | One model request |
| `turn` | session, task, sequence, prompt pointer, start and end | One user prompt and its agent work |
| `task` | team, key (`PAY-142`), title, description, status, status source, field locks, origin (planned or auto), type (task or question), owner, priority, due date, acceptance criteria, parent, repo, branches, token and cost rollups, visibility, last activity | The card |
| `task_contributor` | task, user, calls, tokens, estimated and reconciled cost | Exact cost per person on a task |
| `task_link` | task, session, method (key, branch, MCP, suggestion, auto), confidence, linked by | Many sessions per task |
| `signal` | task, session, call, kind (test run, edit, commit, push, PR opened, PR merged, deploy), outcome, details (command, SHA, PR URL, environment), actor, source (transcript, hook, OTel, GitHub), time | Evidence for status |
| `task_event` | task, kind (status change, edit, link, merge, split), from, to, source (rule, summarizer, user, GitHub), actor, evidence signals | The activity log |
| `billing_line` | billing container, day, model, line item, billed cost, allocation factor, source, state (reconciled or final) | Imported provider cost data |
| `summary` | task, version, title, description, proposed status, confidence, model, tokens, cost | Keeps summarization overhead auditable |
| `audit_log` | actor, action, target, time | Admin and security actions |

Token and cost rollups on `task` are recomputed from `call` rows whenever a call arrives or a link changes, so card totals always equal the sum of linked calls.

## APIs, MCP server and integrations

Everything the dashboard does goes through a public REST API. Agents get an MCP server, and status evidence also arrives from GitHub and from optional harness hooks.

**REST API (v1)**

- Tasks: list with filters, create, update, merge, split, link and unlink sessions, read the activity log.
- Sessions, teams, memberships and keys, with the same permissions as the dashboard.
- Usage: tokens and cost grouped by team, user, task, harness or model over a date range.
- A server-sent events stream for live board updates.
- Auth: the dashboard session, personal access tokens, or org service tokens, with scopes `read:tasks`, `write:tasks` and `admin`.

**MCP server**

Served by the router and registered behind LiteLLM's MCP gateway, so the same virtual key authenticates it and team permissions apply.

| Tool | What it does |
| --- | --- |
| `list_my_tasks` | The caller's Planned and In progress tasks, by priority |
| `get_task` | Details and acceptance criteria for one task |
| `start_task` | Links the caller's current session to a task and moves it to In progress |
| `update_task` | Adds a progress note or proposes a status; never overrides a locked field |
| `create_task` | Creates a planned task from inside the agent |

MCP calls arrive on a separate connection from model calls. The server links them to the caller's most recently active session on the same key within 2 minutes; if two sessions qualify, the link waits and attaches to whichever session makes the next model call.

**Harness hooks and telemetry (optional)**

- A hook endpoint per harness accepts Claude Code HTTP hooks (prompt submit, tool use, stop, session end) and Codex command hooks through a small forwarder script. Hooks give exact turn boundaries and test outcomes sooner than transcript parsing.
- An OTLP endpoint accepts Claude Code and Codex OpenTelemetry logs and joins them to sessions by session ID.

**GitHub app (GitLab later)**

- Subscribes to push, pull request, workflow run and deployment status webhooks.
- Matches events to tasks by commit SHA, PR number or branch already seen in signals.
- Supplies Tested (CI passing on the task's PR), Completed (PR opened or merged, per team rule) and Deployed (a successful deployment status in the repository's configured production environment).

**Outbound**

- Webhooks on `task.created`, `task.status_changed` and `task.linked`, plus Slack notifications such as "task deployed".
- Two-way Jira and Linear sync is planned for a later phase.

## Privacy, security and retention

The router sees source code, prompts and command output, so v1 ships self-hosted in the customer's own cloud next to their LiteLLM deployment, stores raw content for 30 days by default, and shows summaries rather than prompts unless a team opts in.

| Data class | Examples | Default retention | Configurable range |
| --- | --- | --- | --- |
| Call metadata | Model, tokens, cost, latency, session ID | 13 months | 30 days to 7 years |
| Raw payloads | Prompts, code, tool output | 30 days | 0 (never stored) to 90 days |
| Derived data | Titles, descriptions, signals, status history | Life of the task | Deleted with the task or org |

**Requirements**

- **No-storage mode.** With payload retention at 0, bodies pass from the callback to workers in memory, get parsed, and are discarded. Only summaries and signals persist; the trade-off is that tasks cannot be re-segmented or re-summarized later.
- **Redaction.** Secrets (API keys, tokens, private keys) are masked by pattern and entropy checks before storage and before summarization. Summarizer output is scanned again. Optional PII masking can use LiteLLM's Presidio guardrail.
- **Summarizer residency.** Orgs can pin the summarizer to a specific provider and region, or to a self-hosted model, so content never leaves approved providers.
- **Encryption.** TLS 1.2 or later in transit; AES-256 at rest with a separate key per org in the cloud KMS; customer-managed keys for enterprise.
- **Prompt access.** Raw prompts appear in the dashboard only at the team's chosen visibility level, and every view is written to the audit log.
- **Transparency.** Users can see everything collected about their own work, and the setup page states plainly what is captured.
- **LiteLLM hardening.** Keep LiteLLM patched; 2026 disclosures include privilege-escalation CVEs in its proxy ([Obsidian Security](https://www.obsidiansecurity.com/blog/litellm-privilege-escalation-rce)). The LiteLLM admin UI and management API stay on the internal network, and end users authenticate to the product's own dashboard instead.
- **Deletion and export.** User and org deletion purges payloads, summaries and signals within 30 days; users and admins can export their data as JSON.

## Non-functional requirements

The model path must be as fast and available as plain LiteLLM; the tracking path may lag but must stay within the freshness and cost targets below.

| Area | Requirement | Target |
| --- | --- | --- |
| Added latency | Callback work on the request path | Under 2 ms at p99; no extra network hop beyond LiteLLM |
| Availability | Model path | 99.9%, at least 2 LiteLLM replicas; tracking outages never fail requests |
| Availability | Dashboard and API | 99.5% |
| Freshness | New card after a first turn ends | Within 60 s at p95 |
| Freshness | Status change after its signal arrives | Within 60 s at p95 |
| Freshness | Board update after a task write | Within 5 s |
| Scale | v1 design point per deployment | 2,000 active developers, 1 million calls a day, 100 calls a second at peak |
| Storage | Payloads per call | Only messages new since the session's previous call, not the full resent history |
| Cost | Summarization and planning overhead | 2% or less of the org's routed spend per month; alert at 1.5% |
| Cost | Behavior at the cap | Pause non-urgent summaries; new cards fall back to the first prompt, cut to 80 characters, as the title |
| Operability | Metrics and alerts | Queue lag, callback errors, dropped records, summarizer latency and spend, exported to Prometheus |
| Compatibility | Harness drift | CI runs end-to-end tests for each supported harness (Claude Code, Codex, OpenCode, Muse Code, Grok Build, GitHub Copilot) against each new release weekly, since headers and body fields change over releases |
| Deployment | Packaging | Helm chart and a Docker Compose file; Postgres 15+, Redis 7+, S3-compatible storage; a pinned supported LiteLLM version range |
| Browsers | Dashboard | Last two versions of Chrome, Edge, Firefox and Safari |

The scale figures are a sizing assumption to validate with design partners, not measured load.

## Testing strategy

Because the product's value rests on judgment calls, its main test asset is a labeled set of real agent sessions. Conventional tests protect the request path, security and billing, and a release ships only when every layer that applies to the change passes.

**Labeled evaluation set**

- **Source.** Anonymized sessions from internal use and, with consent, from design partners, redacted by the same pipeline as production.
- **Coverage.** Starts at 300 sessions across Claude Code and Codex, extended to OpenCode, Muse Code, Grok Build and GitHub Copilot as each is supported, including subagents, compaction, multi-task and resumed sessions, CI runs, and failing and partial test runs. It grows whenever a user correction reveals a pattern the set lacks.
- **Labels.** Task boundaries, task or question, plan link, the correct status at each turn with its evidence, and a 1 to 5 score for each title and description. Two people label 20% of sessions so their agreement can be measured.
- **When it runs.** On every change to prompts, the summarizer or decision models (including Jev), rules, thresholds or harness adapters.
- **Pass bars.** Segmentation agreement of 90% or more; 95% or more precision on forward moves to Tested, Completed and Deployed, since a wrong forward move costs the most trust; an average title score of 4 or more; and no metric dropping more than 2 points from the last release.
- **Model comparisons.** Candidates, such as Jev against an LLM, run on the same set, reported as accuracy, latency and cost side by side.

**Test layers**

| Layer | What it proves | When it runs | Pass bar |
| --- | --- | --- | --- |
| Unit and contract | Adapters parse headers and bodies correctly; status rules and cost allocation math are right | Every commit | All pass |
| Replay | Recorded traffic from each supported harness (streaming, subagents, compaction, background calls) produces the expected sessions, turns, signals and tasks end to end | Every commit | Output matches stored expectations; any diff is reviewed |
| Labeled evaluation | Segmentation, status, plan links and summaries stay accurate | Every change to models, prompts, rules or adapters | Bars above |
| Harness compatibility | New releases of each supported harness and of LiteLLM still send session headers; Claude Code's headers, request fields and keep-alives pass through unchanged; prompt caching still works | Weekly and on each new release | All checks pass before the version is allowed through managed settings |
| Load | The capture callback stays under 2 ms at p99 at 100 calls a second, and freshness targets hold | Before each minor release | Non-functional targets met |
| Failure injection | With Redis, Postgres, the summarizer, Jev or the GitHub app down, model requests still succeed and dropped records are counted | Before each minor release | Zero failed model requests; exact drop counts |
| Security and tenancy | Each role sees only what the access table allows; nothing crosses orgs; the hook token can't read; removed users lose access; planted secrets are redacted | Every commit, plus an outside penetration test before the beta and yearly after | No open findings above low severity at release |
| Billing | Reconciled totals equal provider bills to the cent; contracted and cache rates price correctly | Every pricing or reconciliation change, and monthly against real exports | Exact match; the variance alert fires on seeded errors |
| Dashboard | Main flows work end to end; light and dark screenshots match; accessibility checks pass; 500 cards load in under 2 s | Every commit, plus a screen-reader pass before each minor release | All pass |

**Safe rollout**

1. **Shadow mode.** New orgs, and new model or rule versions, first run invisibly: tasks and statuses are computed and compared against labels or later user corrections, but the board does not change.
2. **Gradual exposure.** Feature flags turn changes on for internal teams, then a few design-partner orgs, then everyone.
3. **Kill switch.** One setting reduces the router to plain pass-through with cost capture, stopping summaries, status changes and hook responses without touching model traffic.
4. **Gate evidence.** Each rollout gate in Milestones is judged on labeled-set results and shadow-mode comparisons, not spot checks.

## Success metrics

The beta succeeds if automatic tasks need few corrections and cost little to produce. Targets below are starting points for design-partner beta, measured per org over 4 weeks.

| Metric | Definition | Beta target |
| --- | --- | --- |
| Coverage | Share of non-auxiliary calls linked to a task | 95% or more |
| Status accuracy | Share of automatic status changes not reversed by a user within 7 days | 85% or more |
| Title acceptance | Share of automatic titles never edited | 80% or more |
| Segmentation quality | Share of tasks that needed a merge or split | 10% or less |
| Plan linkage | Share of agent tasks linked to a planned task, in teams that use Planned | 60% or more |
| Overhead | Summarization and planning cost as a share of routed spend | 2% or less |
| Adoption | Weekly dashboard users as a share of developers routed through the product | 40% or more |
| Estimate accuracy | Monthly gap between estimated and billed cost, per provider | 5% or less |
| Attribution coverage | Share of billed cost allocated to a team and a named user | 98% or more |

## Milestones and phased rollout

The product reaches outside users at the partner beta, after a capture spike and an internal alpha each pass a measurable gate.

&#91;embedded content: phased rollout · 4 phases, 3 gates\]

Each diamond is a gate; the next phase starts only when its criteria hold for two consecutive weeks. As of Oct 5, 2026 the capture spike has run and passed informally (see Implementation status); the internal alpha has not started, and no gate has been formally assessed. After GA: two-way Jira and Linear sync, GitLab support, and a decision on a hosted offering.

## Risks and open questions

The biggest risk is trust: if statuses are wrong or developers feel watched, the board goes unused.

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Harness releases change headers or body shapes | Sessions fragment, tasks split | Weekly CI against new releases; fingerprint fallback; versioned adapters. Already observed: both harnesses differed from their documentation on first contact, so adapters are corrected against captured sessions and the replay simulator mirrors those captures |
| LiteLLM callbacks miss bodies or headers on some routes | Gaps in tasks and cost | Pre-build spike (passed for the standard routes); fallback to a thin middleware in front of LiteLLM that copies requests. Pass-through routes arrive unparsed and unpriced, so the callback parses them itself and depends on a LiteLLM-internal format that can change |
| Status inferred wrongly, such as tests passing on a subset | Users stop trusting the board | Evidence on every card; conservative rules; manual lock; the labeled evaluation set gates every change |
| Developers see it as surveillance | Low adoption, pushback | Summaries-only default; users see their own data; no individual leaderboards; team-controlled visibility |
| Summarization cost grows with usage | Overhead above 2% | Debounce, digest caps, batch API, hard cap with rule-based fallback |
| Vulnerabilities in LiteLLM | Key or data exposure | Patch policy; admin surfaces on the internal network only |
| Provider cost data has gaps (Priority Tier, Claude Platform on AWS, seat fees) | Some spend cannot be reconciled | Keep those amounts at contracted-rate estimates, labeled; show seat fees per the org's subscription policy |
| Silent sign-in depends on identity-provider and device-management support | Some users see a sign-in prompt | One-time browser fallback; one-command path for unmanaged machines |

**Open questions**

- [ ] Should Completed default to "PR opened" or "PR merged"? Teams can change it, but the default shapes first impressions.
- [ ] Can Muse Code be pointed at a custom base URL? Its documentation describes no provider or endpoint setting. If it cannot, it falls under the non-goal for such harnesses and could be tracked only if Meta adds one.
- [ ] Is subscription-authenticated traffic in scope for v1 (Claude Code signed in with a Claude plan, Codex signed in with ChatGPT), or API keys only? Both were shown to work in Oct 2026 (see Harness integrations), so this is now a product decision, not a feasibility one.
- [ ] If subscriptions are in scope, how are those developers identified? The token helper cannot be used with a plan login.
- [ ] Does Claude Code's prompt caching survive the router? Unconfirmed after one test session.
- [ ] Should Claude Code ever be routed to non-Anthropic models, given the field incompatibilities?
- [ ] When do we offer a hosted version, if ever, given the sensitivity of the data?
- [ ] How should shared or paired sessions be attributed when two people drive one agent?
- [ ] Do per-person cost views need an org-level opt-in for regions where works councils review monitoring tools?
- [ ] Which summarizer model is the default, and must a self-hosted model be supported at launch?

## Sources

- Claude Code: [Gateway protocol reference](https://code.claude.com/docs/en/llm-gateway-protocol), [Other LLM gateways (subscriptions and gateways)](https://code.claude.com/docs/en/llm-gateway), [Monitoring with OpenTelemetry](https://code.claude.com/docs/en/monitoring-usage), [Hooks guide](https://code.claude.com/docs/en/hooks-guide)
- LiteLLM: [Claude Code quickstart](https://docs.litellm.ai/docs/tutorials/claude_responses_api), [Claude Code with a Max subscription](https://docs.litellm.ai/docs/tutorials/claude_code_max_subscription), [Connect Codex CLI](https://docs.litellm.ai/docs/proxy/client_setup/codex_cli), [Role-based access control](https://docs.litellm.ai/docs/proxy/access_control), [OIDC and JWT auth](https://docs.litellm.ai/docs/proxy/token_auth), [Custom callbacks](https://docs.litellm.ai/docs/observability/custom_callback), [MCP permission management](https://docs.litellm.ai/docs/mcp_control), [Enterprise features](https://docs.litellm.ai/docs/enterprise), [Custom model cost map](https://docs.litellm.ai/docs/proxy/custom_model_cost_map)
- LiteLLM issues: [Codex session metadata header (#29978)](https://github.com/BerriAI/litellm/issues/29978), [Claude Code fields on non-Anthropic models (#22963)](https://github.com/BerriAI/litellm/issues/22963), [Cache rates under custom pricing (#27191)](https://github.com/BerriAI/litellm/issues/27191)
- Codex: [Configuration reference](https://developers.openai.com/codex/config-reference), [Advanced configuration](https://developers.openai.com/codex/config-advanced)
- Other harnesses: [OpenCode](https://github.com/anomalyco/opencode), [Meta Model API with coding agents (Muse Code)](https://dev.meta.ai/docs/coding-agents), [Grok Build overview](https://docs.x.ai/build/overview), [Grok Build custom models](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/11-custom-models.md), [Copilot CLI with your own models](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/use-byok-models), [VS Code custom endpoint provider](https://github.com/microsoft/vscode/issues/316915)
- Billing: [Anthropic Usage and Cost API](https://platform.claude.com/docs/manage-claude/usage-cost-api), [OpenAI Usage and Costs API](https://platform.openai.com/docs/api-reference/usage/costs_object), [CloudZero on Anthropic cost data](https://docs.cloudzero.com/docs/connections-anthropic)
- Security: [Obsidian Security on LiteLLM CVEs](https://www.obsidiansecurity.com/blog/litellm-privilege-escalation-rce)
