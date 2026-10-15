# Implementation plan: Jira, monday.com and GitHub integrations

Oct 15, 2026 · phases 1 to 3 built Oct 14; phase 4 done Oct 15 for Jira and monday.com (GitHub's captures wait on its test organization); phases 5 onward not started

**Status (Oct 14, 2026).** Phases 1, 2 and 3 are built and verified: the type check, 238 worker tests and 45 dashboard tests pass, and the lint is clean. Where the build departs from the phase descriptions below:

- The fakes are in-process adapters (`services/worker/src/integrations/fake.ts`), not an HTTP stand-in, and `AMBIENT_PMS_FAKE=1` makes the worker and the dashboard run on them in place of the planned `pnpm dev:pms-stub`. Each process has its own fake state.
- Webhook payloads are normalized from the tools' documented shapes (`deliveries.ts`) and stay provisional until phase 4 captures real ones.
- Switching a container to push mode waits for phase 9; the Integrations page shows every container in pull mode.
- The task panel links a work item by its exact reference; `GET /api/v1/work-items?task=…&q=…` searches titles for a richer picker later.
- Without `AMBIENT_PAYLOAD_MASTER_KEY` a credential is stored marked `plain:`, as payloads are stored unencrypted in local development; the dashboard now reads that key too, to seal what it connects.
- The pms_event, association and link-write sweeps and polling run from the worker's main loop; the metrics they emit are in `metrics.ts`, while the alerts and status rows remain phase 8.
- Phase 4's capture sessions are scripts under `services/worker/test/capture/` (`pnpm --filter @ambiently/worker capture jira|monday`), which record each stage 1 row's response, redact names, emails and ids, and write `test/fixtures/<tool>-<api version>-captured-<date>.json`. Both ran on Oct 15, 2026, Jira on a service account's credential (`TEST_JIRA_CLIENT_ID`/`SECRET`) after Jira was added to the `benkarst` org, monday.com on a member's personal token (`TEST_MONDAY_TOKEN`); their outcomes are under Verification strategy, stage 1, in `spec/pms-integration.md`. Webhook deliveries were captured the same day through an ngrok tunnel in front of `test/capture/receiver.ts` (never in front of the dashboard), driven by `test/capture/webhooks.ts`; each real delivery was run through Ambiently's own `checkDelivery`. `test/contract.test.ts` holds the normalizer and the adapters' expectations to all six fixtures. The capture refuses to write a fixture if any registered name, email, id or host survives redaction.

This orders the work in `spec/pms-integration.md` and `spec/github-integration.md` into phases, each ending with the test suite green and the type check clean. It was written against the repository as it stands today (the Oct 6 implementation status in `spec/ambiently-spec.md`, plus hook capture for Cursor from Oct 7). It names the files each phase touches, what each depends on, and what only you can supply. Nothing in it is committed by the agent; each phase leaves its work in the tree for you to commit.

## Where the specs meet the code

Checked on Oct 14, 2026, before planning:

- **The collision is real and the guard is small.** `explicitTask` in `services/worker/src/segmentation.ts` links any `ABC-123` in the header, branch or prompt to an Ambiently task with that key. `sameTaskHint` in `same-task.ts` returns early on any such string. Neither knows what a Jira key is. Both specs make fixing this the first prerequisite, and it needs the `pms_container` table to know which prefixes are Jira's, so the schema comes first.
- **The evidence path for GitHub already exists in the types.** `SignalSource` includes `github`, `TaskEventSource` includes `github`, and `refreshStatus` in `tasks.ts` re-derives status from every signal on a task whatever its source. GitHub evidence lands as `signal` rows and the status rules need no change.
- **The signals changes are smaller than the GitHub spec says.** `pr_opened` reads only a URL from `gh pr create` output; `pr_merged` keeps a URL or `null`; the commit regex already captures 7 to 40 hex characters, so a full SHA is kept whenever git prints one. What is missing: a GitHub MCP tool's result as a source of `pr_opened`, and the number from `gh pr merge 481`.
- **The hook-event path is the template for tool events.** `apps/web/src/lib/hooks.ts` (ingest: schema, mask, `storable()`, store, one bad event never fails the batch) and `services/worker/src/hooks.ts` (process per session, five attempts, a content-free note on `:dead`) are the shape `pms_event` copies.
- **The association step has a natural home.** `updateTask` in `engine.ts` sets `summaryDueAt` and `sweepSummaries` in `summarizer.ts` claims and runs due tasks on an interval from `main.ts`. The association step is a second sweep of the same shape, outside `processCall`'s transaction as the spec requires.
- **The product's own model calls have one gate.** `model.ts` takes a `purpose` that becomes the second overhead tag, and `OVERHEAD_KINDS` in `engine.ts` lists what the engine records as overhead. Title candidates add `associate` to both.
- **Credentials can be sealed today.** `seal` and `WrappedKeyRing` in `payload-crypto.ts` already wrap per-org keys under the master key; connection credentials use the same ring, bound to the connection's ID.
- **Two product-spec steps the specs lean on are not built.** Step 17 (merge, split, unlink, archive) is what the specs' split and merge rules for links attach to. Step 19 (the labeled evaluation set and runner) is what the 98% precision bar is measured with. Neither blocks the integrations; the plan says where each is waited for.
- **The product spec's GitHub step is superseded.** Step 20 and the Integrations row describe a webhook-driven GitHub app; `spec/github-integration.md` replaces that with the relay, polling and an optional organization webhook. The product spec's Implementation status and Remaining work are updated when phase 7 lands, not before.
- **`pnpm service status` reads Redis, not the worker's metrics.** The specs want tool rows "read from the worker's metrics". That is a new HTTP read of the metrics port in `deploy/ambiently`, and the port is 0 unless `AMBIENT_WORKER_METRICS_PORT` is set, so the rows say "no metrics" rather than go red when it is off.

## Phases

Phases 1 to 3 need no account and no decision. Phase 0 runs beside them. Phases 4 onward wait on phase 0.

| Phase | What | Needs | Size |
| --- | --- | --- | --- |
| 0 | Test accounts and the open decisions | You | |
| 1 | Schema, the key guard, the signals changes, the tool-blind invariant | Nothing | M |
| 2 | The shared integration core, tool-agnostic, against fakes | Phase 1 | L |
| 3 | Dashboard, REST API and access tests for the core | Phase 2 | L |
| 4 | Stage 1 captures against the sandboxes; fixtures; spec corrections | Phase 0 | M, mostly by hand |
| 5 | Jira adapter, pull mode | Phases 2, 4 | M |
| 6 | monday.com adapter, pull mode | Phases 2, 4 | M |
| 7 | GitHub: produced links and evidence, the relay, the app, identity | Phases 2, 4, and the relay decision | XL |
| 8 | Operations: metrics, alerts, status rows, smoke test, weekly live run | Phases 5 to 7 | M |
| 9 | Push mode, Jira and monday.com | Phases 5, 6, and the guard from phase 1 | L |
| 10 | Production checks, labeled evaluation, design partners | Phases 5 to 9 | ongoing |

### Phase 0. What only you can supply

Everything is listed under Prerequisites: accounts for development in `spec/pms-integration.md`. The short version:

1. **An Atlassian developer site** with a service account holding an OAuth 2.0 credential, a second credential to revoke, a second person, issue linking on, a company-managed project with a required field and a transition screen, a second project, and a check of the site's plan under Billing (Free blocks the permission captures; a Standard trial covers them).
2. **A monday.com developer sandbox** with a service user if the API offers one, a dedicated member with a personal token as fallback, a second person, and the boards listed in the spec.
3. **A GitHub test organization** with two users, two public repositories (one with a `production` environment), a development GitHub App, and a second organization owned by the second user.
4. **A tunnel** (Cloudflare quick tunnel or ngrok) for capturing webhook payloads.
5. **Decisions** from the open lists: where the relay runs and who holds the app's key (blocks production for GitHub, not development); whether Jira or monday.com goes first if only one sandbox is ready.

Credentials reach tests only as `TEST_JIRA_*`, `TEST_MONDAY_*` and `TEST_GITHUB_*`, never in the repository.

### Phase 1. Foundations: schema, guard, signals, invariant

Goal: the two prerequisites both specs name, plus the tables everything else writes to, with nothing yet reading from the tools.

**1.1 Schema.** One migration adding the shared tables from the PMS spec's Data model sketch and the GitHub spec's additions: `pms_connection`, `pms_container`, `pms_event`, `project_container`, `work_item`, `task_work_item`, `link_block`, `github_account`, `pull_request`, `task_pull_request`, `task_commit`. Types in `packages/db/src/schema.ts` beside the existing ones (`PmsTool`, `WorkItemStatus`, `AssociationState`, `AssociationMethod`, `ConnectionState`, `ContainerMode`). `OverheadKind` gains `associate`. Constants that client components need go in `constants.ts`. Seed unchanged.

- Files: `packages/db/src/schema.ts`, `packages/db/src/constants.ts`, `packages/db/migrations/0011_*.sql` (via `pnpm db:generate`).
- Done when: `pnpm db:migrate` runs on an empty database and on one with the seed; `pnpm typecheck` passes.

**1.2 The key guard.** `explicitTask` takes the org's foreign prefixes, read once per call from `pms_container` rows whose tool is `jira`, and never links a key whose prefix is among them. `sameTaskHint` skips the model question only when the key names an existing, unarchived Ambiently task (one query it already has the connection for). Keys that were refused are returned as evidence for phase 2's association step, not dropped.

- Files: `services/worker/src/segmentation.ts`, `services/worker/src/same-task.ts`, `services/worker/test/engine.test.ts` (new cases), a new scenario in `replay/scenarios.ts` for the `PAY-1` collision from the spec's list.
- Done when: the collision scenario produces a new automatic task and leaves the planned `PAY-1` untouched; a prompt mentioning a Jira key still asks the same-task question; every existing test passes unchanged.

**1.3 Signals.** `pr_opened` also from a GitHub MCP tool's result, by tool name (a set like `EDIT_TOOLS`), reading the pull request URL or number from the result; `pr_merged` keeps the number from the command when no URL prints. A unit test for each in `services/worker/test`.

- Files: `services/worker/src/signals.ts`, `services/worker/src/commands.ts` if the number parse belongs there, `services/worker/src/replay/sim.ts` for an MCP tool result shape.

**1.4 The tool-blind invariant.** A test that runs every replay scenario twice, once with nothing connected and once with a Jira site and a monday.com board seeded into the new tables (and later, the fakes full of matching work items), and compares tasks, keys, titles, statuses, turns, costs and the count of same-task calls. It passes trivially now and is the guard rail for every later phase.

- Files: `services/worker/test/tool-blind.test.ts`.

### Phase 2. The shared integration core

Goal: everything the PMS spec describes between "One integration, two adapters" and "Receiving changes", built once against an adapter interface and in-process fakes, with no real HTTP client yet. The spec says adapters wait for stage 1 captures; the core does not, because its contract with the tools is the adapter interface.

**2.1 Adapter interface.** `services/worker/src/integrations/adapter.ts`: `testCredential`, `listContainers`, `fetchWorkItems(ids)`, `searchWorkItems(query, containers)`, `openWorkItems(container, since)`, `writeLink(workItem, totals)`, `clearLink(workItem)`, `createWorkItem(container, fields)`, `updateWorkItem(workItem, fields)`, `transition(workItem, category)`, `registerWebhooks` / `removeWebhooks`, `verifyDelivery(request)`, `normalizeEvent(delivery)`, and a `budget()` reading of what the tool reports. Each returns normalized shapes (`WorkItemRef`, `NormalizedEvent`) so nothing above it knows a tool.

**2.2 References.** `integrations/references.ts`: pure functions reading Jira keys, monday.com item IDs, `#123`, `owner/repo#123` and closing keywords from branches, commit messages, pull request titles and bodies, and prompts, each with where it was found. Unit tests cover the spec's list: the `PAY-1` collision, lowercase branches, keys with digits, item IDs among pull request numbers, SHAs and timestamps.

**2.3 Fakes.** `services/worker/test/fakes/{jira,monday,github}.ts`: in-process, stateful, failing on demand (401, 404, 429 with each reason, daily cap, 5xx, timeout), counting every call and keeping every request body. Built now from the documented shapes in the specs' tables, marked provisional, and corrected from phase 4's fixtures. Also runnable as `pnpm dev:pms-stub` for the dashboard.

**2.4 Event path.** `apps/web/src/lib/integrations.ts` and `apps/web/src/app/api/v1/integrations/[connection]/route.ts`: verify (Jira `X-Hub-Signature`, monday.com URL secret and `challenge`, GitHub `X-Hub-Signature-256`), dedupe on the delivery ID, keep only the fields used, mask through `redactDeep` and `storable()`, store in `pms_event`, answer at once. `services/worker/src/pms-events.ts`: process each event alone, five attempts, a content-free note to `:dead`, polled events marked as such. `retention.ts` sweeps `pms_event` with `hook_event`. Under the kill switch, deliveries are answered and dropped.

**2.5 Association step.** `services/worker/src/associate.ts`: a sweep like `sweepSummaries`, due after a summary is written or a reference-bearing signal arrives (`task.associationDueAt`, set in `updateTask` and `summarizeTask`). Strongest evidence first per the spec; only references in branches, commits and pull requests link on their own; prompts and title candidates suggest. Honors `task_work_item` rows in `removed` and `dismissed` states and `link_block`; learns ties (`project_container`, source `inferred`) and proposes the rest. Title candidates through `model.ts` with purpose `associate`, skipped without a model or under the kill switch. Never runs inside `processCall`.

**2.6 Link refresh.** `work_item.linkDueAt` set on any change to its links or linked tasks' totals; a sweep writes the link through the adapter on a debounce, never from `rollupTask`. Totals exclude private tasks.

**2.7 Corrections.** `services/worker/src/associations.ts` (shared with the web, like `tasks.ts`): remove, replace, add, accept, dismiss, block a branch; each records a `task_event` of kind `link` or `unlink` with source `user`, recomputes totals, and schedules the link refresh. Never touches the task's own fields.

**2.8 Connection lifecycle.** `integrations/connections.ts`: seal and open credentials with the org's key ring bound to the connection ID; test on connect; `credential_failed` on the first 401 or 403 with no retry storm; unreachable containers; disconnect with the optional removal of what was written; the 30-day backfill; webhook secret rotation with a 24-hour overlap.

- Tests: unit (references, normalization, verification, backoff, debounce), the corrections layer, ingestion (planted secrets from `packages/redaction/vectors.json`, NUL, duplicates, a poisoned event followed by ten), model calls (overhead tags, skipped under the kill switch), privacy (a canary string in every scenario's prompts never reaches a fake), lifecycle against the fakes. New replay scenarios: Jira key in a prompt, monday.com ID in a pull request, title candidate, learned tie, deleted work item, unattributed work with a key, a correction that sticks, a replaced link, a poisoned event, a revoked credential, disconnecting.
- Done when: the tool-blind invariant still passes with the fakes full of matching work items; every scenario above matches its stored expectations.

### Phase 3. Dashboard and REST API for the core

Goal: every screen and endpoint in the PMS spec's Dashboard table, working against `pnpm dev:pms-stub`, with access tests before any real tool is connected.

- **Queries and mutations.** `lib/queries.ts` gains the task panel's links and suggestions and the work item page; `lib/mutations.ts` gains link, unlink, replace, accept, dismiss and block; `lib/settings-queries.ts` and `lib/settings-mutations.ts` gain connections, containers, modes, ties and push targets. All scoped as today: org admins for connections and modes, team admins or org admins for ties, whoever may edit the task for its links.
- **Screens.** `settings/integrations` (new), the team page's ties and proposals, the task panel's Links section with reasons and corrections, `work-items/[id]` (new), the team review list, a chip on board cards. Shared class names stay in `lib/form-styles.ts`; client components import from `@ambiently/db/constants` only.
- **REST.** Link, unlink, dismiss on `/api/v1/tasks/[key]`, with the task endpoints' permissions.
- **Tests.** `apps/web/test/integrations.test.ts`: who may connect, switch modes, tie, correct and clear a lock; viewers and outsiders cannot; a forged or replayed webhook is refused; no query returns a credential; private tasks counted in totals but not listed.
- Done when: the access cases pass; the dashboard against the stub shows a link appear after a replayed scenario.

### Phase 4. Stage 1 captures

Goal: every row of the two stage 1 tables tried against a real Jira site, monday.com account and GitHub organization, by hand with the agent's help, before any adapter is written.

- A capture script per tool under `services/worker/test/capture/` that runs the listed calls with `TEST_*` variables, replaces names, emails and IDs, and writes fixtures to `services/worker/test/fixtures/` named by tool and API version. Webhook payloads captured through the tunnel into the same place.
- Each claim's outcome is written into the spec's table, and the design corrected in the spec where a claim fails, before phase 5 starts. The fakes from phase 2 are corrected to the recorded shapes.
- Done when: both tables have an outcome in every row that an owned account can answer; rows needing a design partner (SAML, Enterprise Managed Users) are marked as waiting.

### Phase 5. Jira adapter, pull mode

`services/worker/src/integrations/jira.ts`: service-account OAuth 2.0 client credentials with a 60-minute token refreshed on expiry, calls to `https://api.atlassian.com/ex/jira/{cloudId}/…`, remote links by `globalId`, `search/jql` with read-after-write, `changelog/bulkfetch`, admin webhook verification, polling with `updated >= -15m`, backoff on each `RateLimit-Reason`, points budget from the headers. Contract tests against the recorded fixtures; the live sandbox test gated on `TEST_JIRA_*`.

- Done when: a replayed scenario against the sandbox ends with a remote link on the real issue, and the weekly live test passes.

### Phase 6. monday.com adapter, pull mode

`services/worker/src/integrations/monday.ts`: GraphQL with a pinned `API-Version`, service user or member token, column IDs per board (status, assignee, link), `items` in batches of 100, `items_page` polling, `create_webhook` per board and event with the `challenge` echo, URL-secret verification, the daily call budget from `RateLimit`. Contract and live tests as for Jira. The budget test: a simulated busy day stays under half of 1,000 calls.

### Phase 7. GitHub

The largest phase; it splits into four parts that can land separately.

**7.1 Produced links and evidence, polling only.** `integrations/github.ts` and `github-links.ts`: confirm commits, link pull requests by created, branch and commits, record `merge_commit_sha`, read checks, statuses and deployment statuses, and write `signal` rows with source `github` on every linked task; `refreshStatus` does the rest. Removing a produced link withdraws its signals and recomputes. Issues as a third PMS adapter (closing references, linked branches, mentions). During development the installation token comes from a fake relay or a `TEST_GITHUB_TOKEN` variable, so this part does not wait on the relay.

**7.2 The relay.** A new package, `services/relay/`, small and separately deployable: deployment registry, install binding with the `GET /user/installations` check and the session cookie, token grants narrowed by `repository_ids`, sign-in statements signed with published keys, grant records without tokens, its own metrics. The app's private key behind a signing interface with a local-file implementation for development and the cloud signing service left for the relay decision. Tests: open redirect refused, nonce reuse, spoofed installation, narrowing, no token stored.

**7.3 The deployment's side of the relay.** Key pair on first start, registration, token requests before expiry, states `no_token`, `suspended`, `uninstalled`, grant reconciliation, "Install on GitHub" and "Connect your GitHub account" flows, `github_account` with sources `saml`, `sign_in`, `admin`, and verified emails into `user.commit_emails`.

**7.4 Organization webhook.** Optional, straight to the deployment through phase 2's event path, `X-Hub-Signature-256`, the seven events, with polling continuing underneath.

- Tests: the GitHub-blind invariant (statuses may differ only where a listed GitHub signal justifies it), the evidence layer, identity, relay, key rotation, and the fourteen scenarios in the spec, starting from the seed's `flakyLoginTest` and `flakyLoginDeploy`.
- Done when: the seed's flow reaches Deployed from GitHub's evidence alone against the fake, and an owner can install the development app through the relay on GitHub's real pages.

### Phase 8. Operations

- `metrics.ts`: the `ambient_pms_*`, `ambient_associations_total` and `ambient_github_*` series from both specs.
- `deploy/prometheus/alerts.yml`: the eleven alerts, with `promtool test rules` cases.
- `deploy/ambiently`: a row per tool read from the worker's metrics port, red on the conditions listed, "no metrics" when the port is off; `pnpm service retry` says a dropped tool event cannot be given back. Cases in `deploy/tests/test_service.py`.
- `deploy/smoke.sh`: with the stub stack, a replayed scenario produces a link in the fake.
- `.github/workflows/live.yml`: the weekly live sandbox run for all three tools, gated on the `TEST_*` secrets, beside `compat.yml`.

### Phase 9. Push mode

Only after pull mode has run against real sandboxes and the phase 1 guard is in place, since this writes titles and descriptions into customers' tools.

- `services/worker/src/push.ts`: the five conditions for creating (push target, person and board, not private, not a Question, no link, no waiting suggestion, settled), at most one item per task ever, batched writes on the link debounce, field locks from deliveries made by anyone but the integration's account, refused transitions not retried until the status changes, the switch's checks (`createmeta` required fields, the group and label map), the 30-day estimate and the half-budget warning, the privacy notice before the switch takes effect.
- Settings: mode per container, push target per repository, the push settings forms.
- Tests: the push layer and the seven push scenarios from the spec; the privacy test that push requests carry only the listed fields and nothing for private tasks.
- Splits and merges of pushed tasks follow product-spec step 17 when it lands.

### Phase 10. Production checks and measurement

- The nightly drift check, the evidence spot check, grant reconciliation, webhook health, reference health, each as a metric and alert.
- The labeled evaluation set for associations, built on product-spec step 19's runner once it exists; until then, the stored expectations of the replay scenarios are the bar.
- With the first design partners: link precision by tool and method against the 2% removal bar, `ambient_pms_link_writes_total` against the budget, and the proposals (settle time, hold, backfill window, thresholds) confirmed or changed in the specs.

## Interactions with the product spec's Remaining work

- **Step 17 (merge, split, unlink, archive).** The specs' rules for carrying links through splits and merges attach to it. Phases 2 and 9 leave a clearly marked hook for it rather than build split and merge themselves.
- **Step 19 (labeled set).** Phase 10 waits for it. The 98% and 100% precision bars cannot be measured before it exists.
- **Step 20 (GitHub app).** Replaced by phase 7. When phase 7 lands, the product spec's Integrations row, Status model row and step 20 are rewritten to match, and the GitHub app section under APIs, MCP server and integrations points at `spec/github-integration.md`.
- **Step 34 (two-way Jira sync after GA).** The PMS spec's one-way pull and push modes land much earlier than this step assumed; the step is narrowed to what is still left (two-way, Linear, GitLab) when phase 9 lands.

## Order of first sessions

If you say go, the first session does phase 1 end to end: the migration, the guard with its collision scenario, the signals changes, and the invariant test, and leaves the tree for you to commit. Phase 2 follows in several sessions, core first and fakes beside it. Phase 3 can overlap phase 2 once the queries exist. Phase 4 starts the day the first sandbox is ready, and nothing in phases 5 to 7 is written before its captures are in.
