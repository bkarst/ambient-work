# Ambiently — Product Spec

Oct 5, 2026

## Summary and goals

Ambiently is built on a LiteLLM-based router that sits between coding agents and model providers. Six harnesses are named as compatible: Claude Code, Codex, OpenCode, Muse Code, Grok Build and GitHub Copilot; any other harness that accepts a custom base URL is tracked through a fallback. It turns their traffic into tasks with a title, description and status, and shows those tasks on a Kanban board where teams also plan work. Agents need no changes beyond pointing at the router's URL, and people sign in once through company SSO. Sessions that cannot go through the router, such as Claude Code and Codex remote control (`/rc`) and every Cursor session, are captured from the harness's hooks instead.

**Problem.** Teams running several coding agents can see token spend per API key, but not what the work was or how far it got. Planning lives in a separate tracker that never learns what the agents actually did.

**Goals**

1. Create and maintain a task record for agent work from routed traffic alone, or from harness hooks where a session cannot be routed: title, description and status (In progress, Tested, Completed, Deployed).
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

As of Oct 6, 2026 a first vertical slice runs end to end on one machine: a LiteLLM callback captures calls, a worker turns them into tasks with evidence-based status, and a Next.js dashboard shows them live. Real sessions of the three supported harnesses have gone through it: Claude Code and Codex on subscription sign-ins, and OpenCode on API-key models on all three wire formats, on a personal router key and with Ambiently's plugin. Claude Code sessions the router cannot carry, such as remote control, are captured from their hooks instead, which live sessions confirmed. Nothing is deployed, and no rollout gate has been assessed.

This record was checked against the repository on Oct 6, 2026, and updated the same day after the stage 1 work below: all 323 tests pass (191 in the worker, 73 in the callback, 29 in the dashboard, 30 for the install command; counted again on Oct 6 after OpenCode's captures on all three formats) and the type check and lint are clean. One worker test needs an S3-compatible server and is skipped without one. CI ran for the first time on Oct 6: both test jobs passed on GitHub, on Postgres 15 and with the bucket test. The Compose job failed before building anything, because the MinIO images it named are no longer on Docker Hub; the stack now uses SeaweedFS, and no container has yet been built. The weekly compatibility workflow added the same day has not run on GitHub either. What is left, in the order to build it, is under Remaining work, in order.

| Area | Status | Built | Not built yet |
| --- | --- | --- | --- |
| Capture callback | Built | Fail-open `CustomLogger` that only enqueues on the request path; Redis Stream; disk buffer when Redis is down; drop counts; credentials never leave the proxy; each call's bodies staged in a directory or an S3-compatible bucket for the worker to pick up; secrets masked and LiteLLM's own additions removed before anything is stored; requests the upstream rejected on a pass-through route recorded as failed calls; Prometheus metrics; a key is never recorded, only its SHA-256; the proxy's auth hook, which takes the fixed keys, the enrollment token, and personal router keys the dashboard vouches for | A load test at 100 calls a second; an auth hook without the fixed development keys for deployments (see Where the implementation departs) |
| Queue and worker | Built | Redis Streams consumer group with at-least-once delivery; calls of a session processed in order and serialized by a per-session lock; one transaction per call, idempotent on LiteLLM's call ID; failed records retried, then parked on a dead-letter stream after 5 deliveries; hook events from sessions the router never sees, taken a session at a time once they have settled, under the same lock, and dropped after five failed attempts, with a note of them (session, count, error, no content) parked on the same stream; `pnpm service retry` replays the stream on a Mac | A way to replay the dead-letter stream on a server. Metrics now cover the queue: records waiting, the age of the oldest, and dead letters |
| Data model | Built | A table for every entity under Data model, with a development seed (one org, two teams, three users, two planned tasks); later migrations add `call.overhead`, the session's provider account ID and payload state, the turn's harness ID, the org's wrapped payload key, `hook_token` and `hook_event`, the session's capture path and harness release, and the call's route | pgvector and embedding columns; the billing and SSO tables exist but nothing writes to them |
| Harness adapters | Built | Claude Code (verified against 2.1.290 and 2.1.291), Codex (verified against 0.157 and 0.160.1), OpenCode (verified against 1.18.34 on all three wire formats, and 1.18.35 on all three through Ambiently's plugin, each with a compaction, an interrupt and upstream errors), fingerprint fallback for other harnesses; each session's harness release, checked against the releases verified | Adapters for Muse Code, Grok Build and GitHub Copilot, the other three named harnesses (no session of any has been captured); Codex hooks (Claude Code's hook capture is built, see Remote control sessions), OpenTelemetry ingest, MCP pinning, the weekly compatibility run for Claude Code and Codex (OpenCode's is built) |
| Sessions, turns and signals | Built | Per-agent high-water mark; subagent roll-up; auxiliary classification; signals for test runs, edits, commits, pushes, PRs and configured deploy commands; exit codes, the branch and the repository a harness plugin reports; a prompt after an interrupt opens its turn where the harness puts it beside the cut-off tool's result (OpenCode); only the messages new since the previous call are stored | Judging each command of a Codex script by its own exit code (see Findings from real traffic). Seen on real traffic so far: subagents from OpenCode and Claude Code, auxiliary calls from OpenCode, a manual `/compact` from Claude Code, and compaction, interrupts and upstream errors from OpenCode 1.18.35. Not yet seen: automatic compaction from any harness, Claude Code's own auxiliary calls (a headless session makes none), and subagents or compaction from Codex |
| Task segmentation | Partly | Explicit key (header, branch name, prompt); same branch; 30-minute gap; resume by branch within 7 days; Questions; follow-up task after Deployed | Embedding similarity; summarizer `is_new_task`; link suggestions; org-configurable thresholds |
| Summarization | Partly | Capped digest; schema validation; one retry; edits win and become suggestions; 5-minute debounce; overhead recorded per summary; run end to end against a real model; its own calls recorded as overhead and kept out of sessions and tasks; no reasoning requested; a task is claimed before it is summarized, so overlapping sweeps do not pay twice | `proposed_status`, `evidence` and `is_new_task` outputs; batch path; overhead cap; keyword matching to planned tasks; cost per summary is unconfirmed on a priced model (the test model is free); a Question still gets a "Fix …" title and an invented outcome |
| Status model | Built for transcript evidence | Status derived purely from signals, including the exit codes a harness plugin reports; partial and untested badges; manual lock and Resume auto; both loops back; Deployed terminal | GitHub evidence (CI, PR merge, deployments); resuming on an external signal; summarizer proposals |
| Dashboard | Partly | Board (drag, filters, Plan task, live updates), task panel, Home, Planning; Settings for teams (rules, repository map, members), people, the Unattributed queue and the audit log; a Setup page with the install command and each person's connected accounts, their machines captured through hooks, their personal router keys, the agent releases they ran against those checked, and a notice when their OpenCode traffic used Chat Completions; cards from hook-captured sessions labeled as such; a first-run welcome screen that creates the org and proposes the repository map, or opens the sample data; light and dark themes | Insights, the admin half of Setup, the rest of Settings (sign-in, providers and billing, retention, redaction, summarizer, integrations), command palette, notifications, list view and CSV, merge, split, archive, swimlanes, Draft with AI |
| Planning and linking | Partly | Planned tasks with team keys, acceptance criteria and a ready check; linking by key; copyable start commands | MCP server; "Is this PAY-142?" suggestions; rank by drag; CSV import |
| Access control | Partly | Org, team and role model; every read and write scoped to the viewer's teams; private tasks; prompt visibility levels with prompt views audited; manual status changes audited; team and org admins manage teams, members, roles and rules from the dashboard, each change audited; activity with no person behind it can be given to one; plan users identified by provider account under one enrollment token, registered by the install command; personal router keys for API-key harnesses such as OpenCode, made by a signed-in person on the Setup page, vouched for to the router by the dashboard, revocable per machine and revoked with their person | SSO, SCIM, the token helper; the enrollment token as a real LiteLLM key limited to plan routes; Postgres row-level security policies (`org_id` is on every table but not yet enforced by the database); key management |
| REST API | Partly | Tasks: list, plan, read, edit, move, resume auto; server-sent events stream; the install command's enrollment (`/api/v1/enroll`), the hook forwarder's events (`/api/v1/hooks`, on a hook token) and the router's personal key check (`/api/v1/router/verify-key`, on the system key) | Sessions, teams, memberships and usage endpoints; personal access tokens and scopes |
| Billing | Not started | Estimated cost per call, exact rollups per task and per contributor | Billing containers, reconciliation, allocation, exports, budgets |
| Integrations | Partly | A hook endpoint for sessions the router never sees, with per-person hook tokens: Claude Code's remote control, and Cursor (built Oct 7, 2026 from its documentation; no session captured yet) | GitHub app, OTLP endpoint, Codex hooks, hooks as enrichment of routed sessions, outbound webhooks, Slack |
| Privacy and retention | Partly | Credential headers dropped at capture; a no-storage path that carries bodies inline on the queue; redaction of secrets in the callback before storage and in the worker before summarization and on summarizer output, both driven by one rules file and one set of test vectors; bodies that cannot be checked are withheld; the key hash, requester IP and email that LiteLLM attaches to each request are no longer stored; durable payloads hold only what each call added, sealed with AES-256-GCM under a key per org; an hourly retention sweep for payloads, prompt text and call metadata; hook events masked by the dashboard before they are stored, deleted once handled, and swept with the payloads if never handled; hook and router keys stored as hashes only | A cloud KMS in place of the master key, and customer-managed keys; encryption of the staged copy (it relies on the bucket's or disk's own); deletion and export; optional PII masking; redaction throughput under load (measured once: 43 MB a second on a real 154 KB request) |
| Testing | Partly | Unit and contract tests; replay tests whose simulator mirrors captured Claude Code, Codex and OpenCode sessions, and a captured Claude Code hook session put through the real forwarder (323 tests in total), with the dashboard's first tests covering who may change what in Settings, including planted-secret tests on both sides of the pipeline; a CI workflow that runs them, the type check and the lint | Labeled evaluation set, load, failure injection, security, billing and dashboard end-to-end layers |
| Development tooling | Built | A replay command with seven scripted scenarios, written straight onto the stream or sent through the real proxy; a stub model provider, so nothing is billed; a dev proxy with stub, API-key and subscription modes, routing any OpenRouter model as `openrouter/<name>`; fixed dev keys for the seeded users and for the product's own system key | The CI workflow has not run on GitHub yet; its steps pass locally against an empty database, and its first real run is the next push. The weekly compatibility run (`deploy/compat-opencode.sh`, `.github/workflows/compat.yml`) passes locally on OpenCode 1.18.35 and has not run on GitHub |
| Packaging and operations | Partly | A Compose file for the whole stack (proxy, worker, dashboard, Postgres 15, Redis 7, SeaweedFS) with a stub-provider variant and a smoke test; images for the proxy, worker and dashboard; secrets generated on first start, so nothing has to be configured; plan sign-ins by default, with API-key and stub variants; LiteLLM pinned to 1.104.x, checked at start and reported as a metric; Prometheus metrics from the callback and the worker with alert rules; the kill switch; the proxy reaches the dashboard to check personal router keys | None of the container work has run: it is written and checked for syntax only. Its first CI run stopped at pulling MinIO, which is gone from Docker Hub; with SeaweedFS in its place the images still have to build and pass the smoke test for the first time. Helm chart; a production dashboard image that can be signed in to (it runs `next dev` until sign-in exists); more than one worker or proxy replica |

**Verified so far**

- **Capture spike.** Through a real LiteLLM proxy and a stub provider, the callback received full request bodies, headers, identity, tokens and cost on `/v1/messages` and `/v1/responses`, streaming and non-streaming.
- **Claude Code on a Claude plan.** One real session became one task that moved to Tested on its test run. Tracked cost was $0.1784 against $0.178367 reported by Claude Code.
- **Claude Code 2.1.291 on a Claude plan (Oct 6).** Four more real sessions on Haiku, one with a manual `/compact` and a subagent. Each became one task that reached Tested. Tracked input, output, cache-read and cache-write tokens equal Claude Code's own report, and tracked cost equals it to seven decimal places on all four ($0.1125584, $0.0754288, $0.1449273, $0.0902663).
- **Prompt caching through the router (Oct 6).** Within a routed session, every call after the first read 33,800 to 39,500 tokens from cache. Across sessions, the first call of a second routed session read 12,646 tokens that the previous one had written. With tool search on, a routed session ran at 23,700 prompt tokens a call against 23,900 for the same task without the router.
- **Payload storage (Oct 6).** On the four real Claude Code sessions captured that day (42 calls), the stored form came to 312 KB gzipped against 1,624 KB for the full bodies, 19%; the longest uninterrupted session came to 10%. End to end against a local S3-compatible server: the proxy staged 12 bodies in the bucket, the worker stored 12 encrypted payloads and removed all 12 staged copies, the last call held 2 new items on a base of 15, and it rebuilt to the full 17-message request. Not yet run against AWS S3 or SeaweedFS.
- **First run and the install command (Oct 6).** On an empty database, with a proxy, worker and dashboard running locally: three calls from a plan user sent before any setup waited on the stream; the welcome screen created the org; the worker then recorded the calls as one unknown account's. The one-line install, run against a made-up home directory, wrote Claude Code's settings, registered a person the org had never seen, and reported "3 earlier calls are now yours"; a task for that work appeared, owned by them, already Tested, with no admin step. The welcome screen then proposed that repository for their team. The command's own tests pass on the Python 3.9 a Mac ships with. Not yet done: running it against a real home directory and a real session.
- **Metrics and the kill switch (Oct 6).** On a running proxy and worker with the stub provider: the callback reported 12 records enqueued and 12 written; with no worker running the queue showed 12 waiting and the oldest 4.8 seconds old, and 0 once the worker caught up. With the kill switch on, 3 further calls were recorded as cost only: no new session or task, no stored body, and the change in the audit log.
- **Codex 0.160.1 on a ChatGPT sign-in (Oct 6).** One real session of two prompts, the second sent by resuming the first, went through the pass-through route with the router key replaced: seven calls, all successful. It became one session, two turns and one task that reached Tested. Tracked input plus output tokens were 34,494 after the first prompt and 36,625 after the second, exactly what Codex reported each time. Five of the seven calls read 16,256 to 16,896 tokens from cache.
- **Router key on the Codex pass-through (Oct 6).** Against a local stand-in for the upstream, the request arrived with the caller's login token intact and a placeholder in place of the router key. The real session above then ran with the replacement in place, and its stored bodies held neither the router key nor any of LiteLLM's additions.
- **Codex on a ChatGPT sign-in.** One real session became one task that moved to Tested. Tracked input plus output tokens were 17,788, exactly what Codex reported.
- **OpenCode on an API-key model.** Three real OpenCode 1.18.34 sessions on `muse-spark-1.3-contributor`, one per wire format (`/v1/responses`, `/v1/messages`, `/v1/chat/completions`), each became one task with two turns, with the subagent's child session and the title call rolled in. Tracked input, output and cache-read tokens for the main session equal what OpenCode recorded on all three (for example 17,371, 5,330 and 299,514 on `/v1/responses`).
- **Summarizer on a real model (Oct 6).** With the free OpenRouter model behind the dev proxy, four scripted sessions produced four summaries from four model calls. Each call came back through the callback and was recorded as overhead with no session, turn or task, and the tokens on the summaries (1,431) equal the tokens on the overhead calls. A planned card with a locked title received a suggestion instead of an overwrite. The first runs failed in three ways the mocked tests could not show; see Findings from the summarizer's first real run under Task detection and summarization.
- **Permissions.** Checked over the REST API as three users: a member of another team gets 404, a member cannot move someone else's card, and live events reach only the right team.
- **Hook capture of a Claude Code session (Oct 6).** A real Claude Code 2.1.292 session on a Claude plan, not routed: three prompts, the third through a subagent, with a failing test run, an edit, a passing run and two commits. Its hook payloads, put through the install command's forwarder as installed by `--hooks-only`, reached the dev dashboard and worker and became one session, three turns and one card on a new `hook-demo` board, owned by the registered person, at Tested with both commits as evidence and labeled as hook-captured. Tokens equal Claude Code's own report (162 input, 3,112 output, 438,891 cache-read, 26,500 cache-write over 19 requests) and the cost, priced from the running proxy's price map, is $0.1028881 against Claude Code's $0.1028881. The hooks themselves were fired by Claude Code only in the capture, which used a logging hook.
- **A live Claude Code session through the installed hooks (Oct 6).** One prompt on Haiku, not routed, with Claude Code loading the hooks file `--hooks-only` wrote: a failing test, the fix, a passing run, a branch and a commit. Claude Code accepted the hooks, nothing stayed queued and nothing was logged as a problem. The card reached Tested on a new board, with the branch, the repository by its remote and the closing reply. Two defects showed: the first test run's evidence had no task, and one of the seven requests had no turn, so the card counted 1,026 output tokens against Claude Code's 1,190. Both came from background hooks starting late (above); the prompt hook now runs in the foreground and requests are placed by their prompt. Re-read through the fixed forwarder, the session's transcript gives all seven requests under its prompt, 58 input and 1,190 output tokens, as Claude Code reported.
- **A second live session after the fix (Oct 6).** The same task in a fresh repository, with the fixed forwarder installed over the first by re-running the install command. Every piece of evidence (a failing run, the edit, a passing run, the commit) and all seven requests landed under the task and its turn. The card's tokens equal Claude Code's report exactly (58 input, 1,289 output, 161,010 cache-read, 10,345 cache-write), and its cost is $0.043294, the same as Claude Code's.
- **OpenCode 1.18.35 on a personal router key (Oct 6).** In a throwaway home, the install command checked a new personal key with the router, pointed OpenCode's providers at it and wrote the plugin; it also warned that the development machine's own OpenCode, 0.5.29, is older than any release checked. A real session on the free OpenRouter model then ran the tests silently (`python3 -m unittest -q 2>/dev/null`), fixed the code, ran them again, branched and committed. All eight calls went to the key's person, with only hashes stored; the card reached Tested on a new board named after the repository the plugin reported, with the failing run recorded from its exit code alone, since its output said nothing. The Setup page showed the release as checked and the key by its prefix only.
- **OpenCode 1.18.35 through compaction, interrupt and upstream errors (Oct 6).** The same session, driven through OpenCode's server API, on each wire format: two prompts, a compaction, a third prompt, a prompt interrupted mid-command, and a prompt to a model the upstream rejected. On all three, every request reached the router with the plugin's headers, the branch switching from `main` to `fix-average` when the agent created it, and every call ID in the exit-code header was a tool call ID in the request bodies. Each session became five turns (the prompt after the interrupt its own) and one card that reached Tested on a board named after the repository the plugin reported, with the compaction counted as an auxiliary call and the rejected request as a failed one.
- **Codex 0.160.1 after the day's changes (Oct 6).** One routed session on a ChatGPT sign-in, through the configuration the install command writes, which was byte for byte the configuration on the machine: four calls, under the enrolled account, with tokens exactly as Codex reported them (67,559 prompt, 49,664 of them cached, and 403 output). The same run had logging hooks in the project's `.codex/hooks.json`; Codex ran every one, with `--dangerously-bypass-hook-trust`, since it runs a hook only once it has been reviewed. The run also found the Codex script defect under Findings from real traffic.
- **Board freshness.** A task write appears on an open board in about 100 ms in Chrome on a production build, against a 5-second target.

**Where the implementation departs from this spec**

- The `user` entity is stored as `app_user`, because `user` is reserved in Postgres. The repository-to-team map is its own table, `team_repo`.
- `turn` keeps the prompt text and the last reply alongside the prompt pointer. They are raw-payload class data, and the retention sweep clears them with the payloads.
- Environment variables are prefixed `AMBIENT_`. LiteLLM loads the same `.env` file and treats a bare `DATABASE_URL` as its own database. Settings that are not secret are in a committed `config.env`, which `.env` overrides.
- Per-org payload keys are wrapped by one master key from the environment (`AMBIENT_PAYLOAD_MASTER_KEY`), not by a cloud KMS. With a directory and no master key, which is how local development runs, payloads are stored unencrypted; a bucket refuses to start without the key.
- Local development ran on Postgres 14. Nothing used so far needs 15.
- Real-traffic tests that need an API-key model use a free OpenRouter model first, named by `OPEN_ROUTER_MODEL_STRING` (currently `nvidia/nemotron-3.5-lightning:free`) with `OPEN_ROUTER_API_KEY`. Meta's `muse-spark-1.3-contributor` (`MUSE_API_KEY`) is the backup (decided Oct 6, 2026). The dev proxy routes both (`openrouter/*` and `muse-*`); the OpenCode sessions above ran on the Muse model before this decision, and the summarizer run used the OpenRouter one.
- Jev, the decision model named under Testing strategy, is not in use for now (decided Oct 6, 2026). Nothing built depends on it, and its mentions there are deferred.
- The proxy's auth hook is `router/dev_auth.py` in every configuration, Compose included. Its fixed development keys (`sk-dev-*`) are public, so it accepts them only with `AMBIENT_DEV_KEYS=1`, which `router/dev-proxy.sh` and the stub Compose stack set; anywhere else the proxy accepts only the deployment's own enrollment token and system key and personal router keys, and does not start without `AMBIENT_SYSTEM_KEY` (decided Nov 9, 2026). The token exchange and LiteLLM virtual keys of step 10 replace it.
- Personal router keys are long-lived keys the dashboard issues and the auth hook checks with it, not short-lived keys from the token helper, which needs sign-in (steps 11 and 12). They are revoked by hand or with their person.
- Hooks are command hooks that run the install command's forwarder, not HTTP hooks: Claude Code refuses an HTTP hook to a private address, and only a command can read the transcript (see Remote control sessions).

## Remaining work, in order

Everything under "Not built yet" above, as 34 steps in the order to start them. Inside a stage a step can overlap the one before it unless its reason names a dependency; a stage does not start until the one before it is finished. Stages 1 and 2 come before the internal alpha, stage 3 is the internal alpha, stage 4 comes before the partner beta, and stage 5 runs from the partner beta to GA (see Milestones and phased rollout).

Four rules set the order:

- **Verify before extending.** What exists is finished and checked on real traffic before anything is added to it.
- **Safety before other people's data.** No one else's prompts are stored until redaction, retention and real sign-in exist.
- **Measure before tuning.** The labeled set and its runner come before any work on judgment calls (segmentation, summaries, link suggestions), because the spec gates those changes on it.
- **Sources before the features that read them.** GitHub evidence comes before anything that depends on Deployed or on external signals; teams, keys and provider credentials come before billing.

**Stage 1. Close out the slice** (one machine, no new users)

1. **Confirm the account IDs plan traffic carries.** *Done Oct 6, 2026: both IDs are confirmed on real sessions and stored on the session. Whether they stay the same on a second machine is untested.* Plan users are identified by a per-user router key plus a bound provider account ID (decided Oct 6, 2026; see Plan sign-ins under Sign-in and onboarding). Capture the Codex `chatgpt-account-id` header on the pass-through route, check that Claude Code's `account_uuid` stays the same across sessions and machines, and carry both in the call record, changing the callback and the worker together. *Why first:* step 10 builds on these IDs, and one of them has not been seen in a stored capture.
2. **Add the OpenRouter route to the dev proxy.** *Done Oct 6, 2026.* Route the model named by `OPEN_ROUTER_MODEL_STRING`, as decided on Oct 6. *Why here:* steps 3 and 6 need a real model that costs nothing.
3. **Run the summarizer against a real model.** *Done Oct 6, 2026;* three defects found and fixed (see Findings from the summarizer's first real run). Call it through the proxy under a system key, and make the callback and worker recognize its overhead tag so its own calls are recorded as overhead and never become sessions or unattributed calls. *Why here:* it is the only built component that has never met a real model.
4. **Strip the caller's key from the Codex pass-through.** *Done Oct 6, 2026, against a local stand-in for the upstream and then on a real Codex session.* Remove `x-litellm-api-key` before the request goes upstream. *Why here:* it is a known leak of a router credential to a provider, cheap to close, and required now that plan traffic is in v1.
5. **Settle Claude Code prompt caching through the router.** *Done Oct 6, 2026: caching survives; `ENABLE_TOOL_SEARCH=true` is needed to keep prompt size the same.* Compare one session through the router against one without it. *Why here:* if caching is lost, every Claude Code user on a plan uses up their allowance faster, which would change the design before more is built on it.
6. **Capture what real traffic has not shown.** *Partly done Oct 6, 2026. Owed from it: judging each command of a Codex script by its own exit code, which a routed 0.160.1 session showed is needed (see Findings from real traffic). Captured so far: a manual `/compact` and a subagent from Claude Code 2.1.291 are captured and the adapter and simulator corrected. Codex 0.160.1 is captured too, with a second prompt confirming that each turn gets its own `turn_id`; its scripts report results differently from 0.157, and the adapter and simulator are corrected for that. OpenCode 1.18.35 is captured on all three wire formats, each with a compaction, an interrupt and a request a real upstream rejected (on Responses also one it failed mid-prompt), and the adapter and simulator corrected (Oct 6). Still owed: automatic compaction (lowering `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` to 15 did not trigger it, so it needs a long session), Claude Code's auxiliary calls (an interactive session), and subagents and compaction from Codex.* Compaction from any harness, and subagents and auxiliary calls from Claude Code and Codex; correct the adapters and the simulator together. Use Codex's `turn_id` for turn boundaries. *Why here:* these paths are built from documentation only, and both harnesses have already differed from theirs.
7. **Run the tests on every commit.** *Done Oct 6, 2026 for the tests: both test jobs pass on GitHub. The Compose job has yet to pass (see Packaging and operations above).* Continuous integration for the unit, contract and replay tests and the type check. *Why here:* every later step changes code these tests protect.

**Stage 2. Make it safe for other people's work** (the gate into the internal alpha)

8. **Redaction.** *Done Oct 6, 2026, ahead of the rest of stage 2, while stage 1 waits on plan limits.* Mask secrets by pattern and entropy before storage and before summarization, and scan summarizer output. *Why here:* it must exist before anyone else's prompts are stored, and the labeled set in step 19 is redacted by the same pipeline.
9. **Payload storage and retention.** *Done Oct 6, 2026, ahead of the rest of stage 2. Left for step 29: a cloud KMS and customer-managed keys.* Store only the messages new since the previous call; move payloads to S3-compatible storage encrypted with a key per org; add retention jobs for payloads, for `turn` prompt text and for call metadata. *Why here:* the stored format has to be settled before real payloads pile up in the old one.
10. **Router identity.** *Plan users are done differently (Oct 6, 2026): one enrollment token and identity by provider account, built on the development auth. What is left for them here is making the token a real LiteLLM key that can only reach routes forwarding the caller's own sign-in. Personal router keys for API-key traffic are built the same day (see Personal router keys under Sign-in and onboarding), on the same auth hook; they stand in for the token exchange until it exists.* Replace the fixed dev keys with LiteLLM virtual keys, each issued under its org, and stop accepting the fixed keys outside development, so that a call's org comes from its key and not from the worker's fallback to the first org (see Every request resolves to its org, person and project); build the auth service with token exchange; keep users and teams in sync with LiteLLM; make the `/codex` pass-through a supported route beside `/v1/responses`; add service keys for CI with last use and revocation. *Depends on step 1.*
11. **Dashboard sign-in and tenancy in the database.** OIDC SSO, with email magic links for small teams, in place of the development stub; Postgres row-level security on `org_id`. *Why here:* the stub lets anyone pick any user.
12. **Token helper and install command.** *The install command is done for plan sign-ins (Oct 6, 2026), and for OpenCode on a personal router key the same day. The token helper, and with it short-lived keys, remains.* Browser sign-in, a refresh token in the OS keychain, and one command that writes the Claude Code and Codex configuration, `ENABLE_TOOL_SEARCH=true` included. For a developer on a plan the command writes the plan variant instead (the static identity header and, for Codex, the `/codex` provider block, with no `apiKeyHelper`). *Depends on step 10.* The spec ships these in the internal alpha.
13. **Admin basics.** *Done Oct 6, 2026, ahead of the rest of stage 2.* Settings pages for teams, members, roles, the repository-to-team map and team policies (the Completed definition, partial tests, test and deploy command patterns, prompt visibility); the Unattributed queue with re-attribution; an audit log view. *Why here:* all of this can only be changed in the database today.
14. **Setup page.** *The personal half is done (Oct 6, 2026); the admin view of who has not connected remains.* Each person's connection status per harness, the install command, and for admins who has not connected. *Depends on steps 12 and 13.*
15. **Run it as a service.** *Done Oct 6, 2026, ahead of the rest of stage 2: metrics, the LiteLLM pin and the kill switch are built and checked on a running proxy and worker. The Compose file and images are written but have never been built; their first run is CI's.* A Docker Compose file, a pinned LiteLLM version range, Prometheus metrics (queue lag, callback errors, dropped and dead-lettered records, summarizer latency and spend) and the kill switch. *Why here:* an alpha that cannot be watched or switched off cannot be judged or trusted.
16. **Hook capture for remote control sessions.** *Added Oct 6, 2026, after remote control was found not to work through the router. Done for Claude Code the same day: a real 2.1.292 session captured, and everything below built and checked against it, end to end on the dev stack by replaying its hook payloads through the installed forwarder, then once live with Claude Code running the installed hooks. The live run found hooks starting late and out of order; fixed the same day, and a second live run matched Claude Code's own report exactly. Not yet run with an interactive `/rc` session. Cursor added Oct 7, 2026, built from its hooks reference: its agent never reaches the router, so the install command hooks it whenever it finds it; no Cursor session has been captured yet (see Cursor under Remote control sessions). Codex remains. Its hooks fire from a project's `.codex/hooks.json` (captured Oct 6 on 0.160.1), but only once reviewed with `/hooks`, so the install command cannot make them run on its own; that is why the earlier `-c` run fired none.* Capture a real remote control session from Claude Code, and from Codex, with its hooks, then build the hook endpoint, the Codex forwarder script and the worker path that turns hook events into turns and signals, with redaction, retention and the kill switch applied as for routed calls; issue per-person hook tokens at registration, with revocation on the Setup page; have the install command write the hooks with the person's token; label hook-captured sessions on the board. See Remote control sessions under Harness integrations. *Why here:* many developers use remote control, and without this their work is missing from the alpha. *Depends on steps 8 and 12.*

**Stage 3. Internal alpha: measure, then tune**

17. **Corrections on the board.** Merge, split by turns, unlink a session, archive and restore, each with its REST endpoint. *Why first:* these are the corrections the success metrics count.
18. **Success-metric instrumentation.** Coverage, status reversals, title edits, merges and splits, plan linkage and overhead, per org. *Depends on step 17.*
19. **Labeled evaluation set and runner.** Collect and label alpha sessions, toward 300 across Claude Code and Codex; build the runner that scores them against the pass bars; add shadow mode. *Why here:* steps 21 and 22 change judgment calls, and each such change is gated on this set.
20. **GitHub app and GitHub identity.** Push, pull request, workflow run and deployment status webhooks, matched to tasks by commit, PR or branch; linked GitHub accounts and verified commit emails; the precedence rule (manual, then external, then transcript, then summarizer); resuming on an external signal; unknown authors to the Unattributed queue. Settle the Completed default (PR opened or merged) here. *Why here:* it completes scenario 1, which cannot reach Deployed from a merge and deploy without it.
21. **Segmentation and summarizer judgment.** Embeddings in pgvector; the summarizer's full output (`is_new_task`, `proposed_status`, `evidence`); ambiguous turns sent to the summarizer; attaching new sessions to open tasks, with a suggestion below high confidence; org-configurable thresholds; the overhead cap and its fallback; the batch path; the default summarizer model; summaries of Questions, which the first real run got wrong; a check of the cost recorded per summary on a priced model. *Depends on steps 3 and 19.*
22. **Planning and linking.** The MCP server and its five tools behind LiteLLM's MCP gateway; "Is this PAY-142?" suggestions; suggested ticks on acceptance criteria; Draft with AI; rank by drag, bulk edit and CSV import. *Depends on step 21* for keywords and embeddings.
23. **Rest of the dashboard.** List view and CSV export; sorting by cost and priority; the remaining filters (label, date range, status source, org scope); swimlanes and the compact density; Home's live strip, weekly cost comparison and org health band; the command palette; the notifications inbox; Insights on estimated cost; keyboard equivalents for drag; virtualized columns.
24. **Rest of the REST API.** Sessions, teams, memberships, keys and usage endpoints; personal access tokens and org service tokens with scopes; outbound webhooks and Slack notifications. *Why last in the stage:* each step above adds the endpoints for its own feature; this fills in what no dashboard feature forced.

**Stage 4. Before the partner beta**

25. **Billing.** A billing container per team per provider, with provisioning; contracted-rate pricing with every rate set, cache rates included; the daily pull; allocation; the Estimated, Reconciled and Final labels; other line items; the variance report and alert; FOCUS exports; budgets and forecasts; the subscription policy and its "covered by subscription" label; the billing test layer. *Depends on steps 10 and 13,* and needs API-key traffic to reconcile, since plan traffic has no per-token bill.
26. **More harnesses.** Grok Build and GitHub Copilot (CLI and VS Code), and Muse Code once its open question is answered. For each: capture a real session, then write the adapter and simulator together. Add the weekly compatibility run for every supported harness, on plan sign-ins as well as API keys for Claude Code and Codex. *OpenCode's is built (Oct 6, 2026): `deploy/compat-opencode.sh` runs the newest release through the router against the stub provider each Monday and checks that the adapter recognizes it, the plugin's headers arrive and an exit code decides a test run. Run against the 0.5.29 installed on the development machine, it failed as it should: no session was recognized.*
27. **Hooks and telemetry.** *For OpenCode, the enrichment that mattered is built (Oct 6, 2026): its plugin reports exit codes, branch and repository in headers on the routed requests themselves, so no hook endpoint is involved.* Hooks as enrichment on routed sessions, on step 16's endpoint and per-person tokens; the OTLP endpoint, which also supplies cost and tokens for hook-only sessions; and the plugin that carries the hooks and the MCP server. *Depends on steps 16 and 22.*
28. **Managed identity and onboarding.** SCIM, including what deprovisioning does to keys and open tasks; identity-provider groups mapped to teams; silent device sign-in; managed-settings and Codex config bundles; the machine certificate path; native JWT mode; the CI actor header; shared-key detection. *Depends on steps 10 to 12 and 27.*
29. **Privacy completion.** Deletion and export; summarizer residency; customer-managed keys; optional PII masking; a plain statement on the Setup page of what is captured; no-storage mode as an org setting, checked end to end.
30. **Hardening.** The load test at 100 calls a second; failure injection; security and tenancy tests; dashboard end-to-end tests with light and dark screenshots, accessibility checks and the 500-card load; the outside penetration test; a LiteLLM patch policy.
31. **Customer packaging.** The Helm chart with at least two LiteLLM replicas, Postgres 15+, Redis 7+ and S3-compatible storage; feature flags; shadow mode for new orgs. *Why last:* it packages everything above for a partner's cloud.

**Stage 5. Partner beta to GA**

32. **Run the beta against the success metrics.** Measure each org over 4 weeks, tune thresholds on the labeled set, and grow the set from user corrections.
33. **Remaining v1 items.** Cross-team saved boards, Slack and email digests, and read-only phone views.
34. **After GA.** Two-way Jira and Linear sync, GitLab support, and the decision on a hosted offering.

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

Requests cross the top row and are never held for tracking. Everything below the queue works on copies of finished calls, plus hook, telemetry and GitHub events from the ingest API. A remote control session never crosses the top row: its hook events are its only capture (see Remote control sessions under Harness integrations).

**Key decisions**

- **LiteLLM as ingress.** It already serves `/v1/messages` for Claude Code and `/v1/responses` for Codex, issues virtual keys and tracks spend per key, user and team ([Claude Code setup](https://docs.litellm.ai/docs/tutorials/claude_responses_api), [Codex setup](https://docs.litellm.ai/docs/proxy/client_setup/codex_cli)).
- **Self-hosted first.** All components deploy into the customer's cloud from one Helm chart.
- **A queue between capture and processing.** Redis Streams in v1, with Kafka as an option above the v1 design point.
- **Hooks where the router cannot go.** Remote control does not work through LiteLLM (found Oct 6, 2026), so those sessions are recorded by the harness's hooks and enter the same worker.
- **The summarizer is a LiteLLM client.** It calls a small model through the same proxy with a system key, so its cost lands in the same ledger, labeled as overhead.

## Harness integrations

The compatible harnesses are Claude Code, Codex, OpenCode, Muse Code, Grok Build and GitHub Copilot. The first three have adapters verified against real sessions; Muse Code, Grok Build and GitHub Copilot are not built, and their rows below hold only what their documentation says until a session of each is captured. Each harness connects by pointing its base URL at the router and authenticating with a per-user LiteLLM virtual key. The router identifies the harness and session from headers the harness already sends, so no plugin is required for basic tracking.

| Harness | API format and route | Configuration | Session identifier | Optional enrichment |
| --- | --- | --- | --- | --- |
| [Claude Code](https://code.claude.com/docs/en/llm-gateway-protocol) | Anthropic Messages, `/v1/messages` | `ANTHROPIC_BASE_URL` = router URL, `apiKeyHelper` = the token helper and `ENABLE_TOOL_SEARCH=true`, pushed through managed settings | `x-claude-code-session-id`; `x-claude-code-agent-id` on subagent calls (a subagent of the main conversation sends no `x-claude-code-parent-agent-id`) | HTTP hooks; [OpenTelemetry export](https://code.claude.com/docs/en/monitoring-usage) with a per-prompt `prompt.id` |
| [Codex CLI and desktop app](https://docs.litellm.ai/docs/proxy/client_setup/codex_cli) | OpenAI Responses, `/v1/responses` | Provider block in user-level `~/.codex/config.toml`: `base_url` = router URL + `/v1`, `wire_api = "responses"`, and an auth command that calls the token helper | `session_id` (or `thread_id`) inside the JSON `x-codex-turn-metadata` header; 0.157 repeats both in `session-id` and `thread-id` headers and in the body's `client_metadata` | [Lifecycle hooks](https://developers.openai.com/codex/config-reference), `notify` on turn completion, `[otel]` export |
| [OpenCode](https://github.com/anomalyco/opencode) | Whichever its provider block speaks: `/v1/responses` (its OpenAI-style providers), `/v1/messages` (`@ai-sdk/anthropic`) or `/v1/chat/completions` (`@ai-sdk/openai-compatible`) | Written by the install command with `--key`: its built-in `anthropic` (Messages) and `openai` (Responses) providers in `~/.config/opencode/opencode.json` get `options.baseURL` = router URL + `/v1` and `options.apiKey` = the person's router key, and Ambiently's plugin goes in `~/.config/opencode/plugins/` | `x-opencode-session-id`; a subagent is a child session that also sends `x-opencode-parent-session-id` | The plugin adds `x-ambient-work-exit-codes` (each shell command's exit code by tool call ID, which OpenCode keeps from the model), `x-ambient-work-branch` and `x-ambient-work-repo` (from git, the repository by its remote) to every request it sends the router, and to no other endpoint |
| [Muse Code](https://dev.meta.ai/docs/coding-agents) (`muse`, Meta's terminal agent) | Not documented; Meta's API serves all three formats | Not documented: it "needs no provider config", and no base URL setting is described | Not captured | Not captured |
| [Grok Build](https://docs.x.ai/build/overview) (`grok`, xAI's terminal agent) | OpenAI-compatible; the exact route depends on the model entry's `api_backend` | A `[model.<name>]` entry in `~/.grok/config.toml` with `base_url` = router URL + `/v1` and `env_key` naming the variable that holds the caller's key ([custom models](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/11-custom-models.md)) | Not captured | Not captured |
| GitHub Copilot, with its own-model (BYOK) setting only: [Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/use-byok-models) and Copilot Chat in VS Code | CLI: `/v1/chat/completions` (provider type `openai`) or `/v1/messages` (`anthropic`). VS Code: Chat Completions, Responses or Messages, chosen per model | CLI: `COPILOT_PROVIDER_BASE_URL` = router URL, `COPILOT_PROVIDER_TYPE` and `COPILOT_PROVIDER_API_KEY` = the caller's key. VS Code 1.122+: a Custom Endpoint provider entry pointing at the router | Not captured | Not captured |
| [Cursor](https://cursor.com/docs/agent/hooks), the editor and the `cursor-agent` CLI | Not routed: the agent sends its model requests to Cursor's servers | None: captured through its hooks only (see Cursor under Remote control sessions) | `conversation_id` on every hook event; `generation_id` for each prompt | Its hooks are the capture |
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

Subscription sign-ins are in scope for v1 (decided Oct 6, 2026). Both harnesses can run through the router while billed to the developer's own plan instead of an API key. The router forwards the harness's provider login upstream and identifies the caller from a separate `x-litellm-api-key` header.

| Harness | Harness configuration | Router side |
| --- | --- | --- |
| Claude Code on a Claude plan | `ANTHROPIC_BASE_URL` = router URL, `ANTHROPIC_CUSTOM_HEADERS` = `x-litellm-api-key: Bearer <key>` and `ENABLE_TOOL_SEARCH=true`. No `apiKeyHelper`, `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_API_KEY`: any of them replaces the plan login | `forward_client_headers_to_llm_api: true` on the normal `/v1/messages` route; LiteLLM forwards the OAuth token and prices the call ([LiteLLM tutorial](https://docs.litellm.ai/docs/tutorials/claude_code_max_subscription)) |
| Codex on a ChatGPT sign-in | Provider block with `base_url` = router URL + `/codex`, `wire_api = "responses"`, `requires_openai_auth = true` and `http_headers` carrying `x-litellm-api-key` | A LiteLLM pass-through endpoint from `/codex` to `https://chatgpt.com/backend-api/codex` with header forwarding. The normal `/v1/responses` route drops the caller's `Authorization` header, so it cannot carry this traffic |

Limits of this path:

- The caller's key is a static header value, so the short-lived token helper cannot be used (see Sign-in and onboarding).
- The Codex pass-through forwards every request header upstream. The route's configuration therefore overwrites `x-litellm-api-key` with a placeholder, so the router key never leaves the proxy (done Oct 6, 2026; the header name still goes upstream with the placeholder). Every other header the harness sends is forwarded as it is.
- LiteLLM neither parses nor prices pass-through traffic. The callback rebuilds the response and token usage from the raw event stream and applies list prices itself. It also skips pass-through requests that are not model calls, such as Codex listing models.
- Prompt-cache reads through the router are confirmed for Codex and, since Oct 6, 2026, for Claude Code, within a session and across sessions.
- Behind a custom base URL Claude Code turns tool search off unless `ENABLE_TOOL_SEARCH=true` is set, and then sends every tool definition in full on every call (see Findings from real traffic). The setting must ship with the router URL.

**Remote control sessions (found Oct 6, 2026; Claude Code built the same day)**

Claude Code's remote control (`/rc`) does not work through the router. This was found while using the product, not in testing. The cause is Claude Code's own: it turns Remote Control off whenever `ANTHROPIC_BASE_URL` points anywhere but api.anthropic.com. `claude doctor` on 2.1.292 says so in as many words ("Remote Control is only available when using Claude via api.anthropic.com … unset it"), and `_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL` is documented in the binary as not applying to it. So no proxy change can carry these sessions, and the same holds for any gateway, not only LiteLLM. Remote control is widely used, and Codex now has its own, so these sessions cannot be left untracked. Codex's remote control has not been tried; it gets the same treatment until a captured session shows otherwise.

The rule: **a remote control session is not routed through LiteLLM. Its prompts and tool activity are recorded through the harness's own hooks, and the worker summarizes them like any other session.** Hooks change from optional enrichment into a capture path of their own.

| Harness | Hooks that capture the session | What they carry |
| --- | --- | --- |
| Claude Code (built; captured on 2.1.292) | Command hooks in `~/.claude/settings.json`, each running the forwarder (`connect.py hook`, copied to `~/.claude/hooks/ambient-work.py`): `SessionStart`, `UserPromptSubmit`, `PostToolUse` and `PostToolUseFailure` for `Bash`, `Edit`, `Write`, `MultiEdit` and `NotebookEdit`, `Stop`, `SessionEnd` ([hooks guide](https://code.claude.com/docs/en/hooks-guide)) | Session ID, working directory, transcript path and the prompt's ID on every event; the prompt text on prompt submit; the tool's name, input and response after each tool use, with the exit code in the error text on failure; the agent's closing reply on stop. A subagent's tool events carry its `agent_id` |
| Codex (captured on 0.160.1; not built) | Command hooks in `hooks.json` or `config.toml`, in `~/.codex/` or a project's `.codex/` (the `hooks` feature is on by default; `codex_hooks` is its deprecated name). Codex runs a user or project hook only once someone has reviewed it with `/hooks`, which records its hash under `hooks.state`; `--dangerously-bypass-hook-trust` runs them once without that. Hooks from managed configuration are trusted without review | Thread ID as `session_id`, `turn_id` and `model` on every event, the prompt on `UserPromptSubmit`, the closing reply on `Stop`. A shell result arrives as plain text with no exit code, and edits as an `apply_patch` tool. The session log (`~/.codex/sessions/…/rollout-….jsonl`, given as `transcript_path`) holds running token totals that matched the router's to the token |

Why command hooks, not HTTP hooks, found on 2.1.292:

- **HTTP hooks cannot reach most deployments.** Claude Code refuses an HTTP hook whose host resolves to a private or link-local address (only loopback is allowed), which is where a self-hosted dashboard usually is.
- **Hooks must not keep the agent waiting, and background hooks run late.** Tool hooks run in the background (`async`). On the live run Claude Code started them 1.5 to 3 seconds after the event and in no fixed order: the prompt's ran after the first tool's, so that test run's evidence arrived before its turn existed. Three hooks therefore run in the foreground, where Claude Code waits for them: `UserPromptSubmit`, so a turn's prompt is queued ahead of everything in the turn (about a tenth of a second per prompt), and `Stop` and `SessionEnd`, since in a headless session Claude Code exits without waiting for background hooks and the capture lost both. Foreground hooks only write to disk and start a detached sender.
- **Only a command can read the transcript,** which is where the tokens are (below).

What the forwarder does with an event: it reads the branch and the repository from git (the repository named by the remote, never with a credential from its URL), keeps a shell command's output to 8,000 characters (its start and end) and reports a file edit by its path only. It queues the event in `~/.ambient-work/outbox.jsonl` and sends the queue to `POST /api/v1/hooks` with the person's hook token, oldest first. A dashboard that cannot be reached leaves the queue for the next hook; a refused token empties it and is noted in `~/.ambient-work/hook.log`, which `connect.py status` shows. The dashboard takes a batch an event at a time: one that is not an event is refused, one that will not store is kept by its identifiers and numbers only, and its answer says how many of each, which the forwarder notes. Text Postgres cannot hold (a NUL, half of a surrogate pair) is replaced first. A batch fails, and is sent again, only when the database takes none of it. A queue whose oldest event has waited ten minutes with later ones queued behind it is stuck; `connect.py status` and `pnpm service status` say so, the latter in red, with a notification. It skips a session whose `ANTHROPIC_BASE_URL` points elsewhere, since the router or another gateway sees that one itself. It never fails the hook and prints nothing.

**Tokens and cost come from the transcript.** Hook events carry no usage, but every event names the session's transcript, where Claude Code records each model request's model and four token counts under its request ID, and each subagent's in a file beside it. The forwarder reads what the files gained since its last look and sends one usage event per request: the counts, the model and the prompt the request answers, nothing else from the file. The prompt comes from the `promptId` Claude Code writes on each user line of the transcript, a subagent's included, which is the same ID the prompt hook reports; so a request is placed by its prompt, not by comparing clocks. The worker records it as a call and prices it at list price from the proxy's own price map (`/public/litellm_model_cost_map`, the map the callback prices pass-through calls with). On the captured session (three prompts, one through a subagent, 19 requests) the tokens equal Claude Code's own report exactly (162 input, 3,112 output, 438,891 cache-read, 26,500 cache-write) and the cost comes to $0.1028881 against Claude Code's $0.1028881. The capture showed two things about the format:

- **A request is written once for every block of its reply.** The main transcript writes them when the reply is done, all with the final count; a subagent's is written as the reply streams, and only the line with the reply's stop reason has the final count. The forwarder counts a request only from such a line, once.
- **The format is internal to Claude Code and undocumented,** like the wire formats, so it gets the same rule: capture a session on a new release before trusting it.

The counts come from the developer's machine, like the provider account ID: good for showing what a task cost, not a bill.

Requirements, as built:

1. **One pipeline after capture.** The dashboard masks each event and stores it in `hook_event` (`apps/web/src/lib/hooks.ts`). The worker takes a session's events once they have settled for two seconds, in the order they fired, under the same per-session lock as routed calls, and turns them into the same session, turns, signals, calls and task (`services/worker/src/hooks.ts`), deleting each event once it is handled. A prompt opens a turn keyed by the harness's prompt ID; a tool result feeds `signals.ts` under the rules that already apply, deduplicated against the same tool call from any path; a usage event becomes a call on its prompt's turn (on the turn open when it was made, for a prompt that opened none). Evidence and calls that arrive before their turn exists join it when it opens. The same events arriving twice change nothing. A session whose events fail five times is dropped and counted.
2. **Same privacy rules.** Events are masked with `packages/redaction/rules.json` before they are stored; an event that cannot be checked keeps only its identifiers and numbers. Waiting events and the prompt and reply text taken from them are payload-class data for retention. With the kill switch on, only the usage events are kept, as cost.
3. **The summarizer is unchanged.** It reads hook-only sessions the same way it reads routed ones, and whether a prompt continues the current task is asked the same way. Its own model calls still go through the proxy under the system key; remote control limits the developer's harness, not the product's calls.
4. **Fail open.** A hook never blocks the harness, and what cannot be sent waits on disk (up to 20 MB) for the next hook.
5. **Labeled as hook-captured.** `session.captured_by` records the path, and cards from such a session say "hooks"; the task panel says "captured through hooks". Events for a session the router already captures are dropped: using hooks to enrich a routed session is step 27.

What hook-only sessions lose:

- **Stored request bodies.** The router's payload store does not apply. The agent's replies are known only as far as the hooks report them: the closing reply of each turn, not the steps between.
- **Tool calls other than shell commands and edits.** Reads, searches and subagent launches send nothing; they are not evidence of where a task stands.
- **The provider account ID.** Plan users are identified by the account their harness reports on model calls (see Plan sign-ins). Hook events do not carry it, so a hook-only session takes its person from the per-person hook token instead (see Hook authentication under Sign-in and onboarding).
- **Auxiliary calls are not told apart yet.** Every request in the transcript becomes a call on the turn; whether Claude Code's own calls (titles, compaction) appear there was not seen in the capture, which was headless.

**Choosing the path.** `/rc` is issued inside a running session, after the harness has fixed its base URL, so a session cannot leave the router partway through. The choice is per developer, made by the install command: `--hooks-only` leaves Claude Code talking to Anthropic directly and installs the hooks; without it Claude Code goes through the router and the hooks are removed. The Setup page offers both. Org settings that force traffic through the gateway (see Keeping traffic on the router) would break remote control for those developers.

**Cursor (built Oct 7, 2026 from its documentation; no session captured yet)**

Cursor's agent, in the editor and in the `cursor-agent` CLI, sends its model requests to Cursor's own servers, which call the providers. Nothing points it at a gateway on the developer's network the way `ANTHROPIC_BASE_URL` does for Claude Code (routing it has not been tried), so a Cursor session never reaches the router and its hooks are the only capture. The install command writes them whenever it finds Cursor, with or without `--hooks-only`: entries in `~/.cursor/hooks.json`, each running the forwarder copied to `~/.cursor/hooks/ambient-work.py` with `--harness cursor` ([hooks reference](https://cursor.com/docs/agent/hooks)). The person's own entries in that file are kept, and `connect.py disconnect` removes only ours.

| Cursor hook | Sent as | What it carries |
| --- | --- | --- |
| `sessionStart` | `session_start` | The workspace root, with the branch and repository read from git |
| `beforeSubmitPrompt` | `prompt` | The prompt; its `generation_id` names the turn |
| `postToolUse` and `postToolUseFailure`, for `Shell`, `Write` and `Delete` | `tool` | The command and its output, or the file's path; `tool_use_id`. A tool the person refused is not sent |
| `afterAgentResponse` | `stop` and `usage` | The closing reply. The editor runs this hook; the CLI does not |
| `stop` | `stop` and `usage` | The turn's token counts |
| `sessionEnd` | `session_end` | Why it ended |

What differs from Claude Code:

- **The session is the conversation, the turn the generation.** Every event carries `conversation_id`, and `generation_id`, which changes with each prompt and stays the same through its turn.
- **Tokens come per turn, not per request.** `stop` and `afterAgentResponse` carry `input_tokens`, `output_tokens`, `cache_read_tokens` and `cache_write_tokens`, summed over the turn's model requests, with the cache counts inside the input count. That is how Cursor's staff described them in Aug 2026; the hooks reference does not list them yet. The forwarder sends one usage event per turn, its input less the cache counts, under the generation's ID, so the two hooks reporting it count once; the worker records it as one call on the turn, at list price under the model name Cursor gives. A subagent's requests are not in the counts, Cursor's transcript holds no usage at all, and a model name the proxy's price map does not know costs 0. Cursor's Admin API reports each request with its conversation ID, but only to Enterprise team admins, and is not used.
- **No exit code is documented.** A shell result arrives as JSON text in `tool_output`. The forwarder takes `exitCode` or `exit_code` from it when present; without one the result is unknown, not a success, and a test run counts only on what its output shows, as for OpenCode.
- **Cursor runs Claude Code's hooks too.** Its third-party hooks setting, on by default in the editor and always on in the CLI, runs the hooks in `~/.claude/settings.json` with Cursor's own payloads. The forwarder started from Claude Code's settings drops any payload that carries `cursor_version`, so a Cursor session is captured once, through Cursor's own hooks.
- **Its hooks answer in JSON.** Cursor reads a hook's output as JSON and merges the answers of every hook that ran, so the forwarder prints `{}`: it allows, blocks and adds nothing, and overrides no other hook's answer. Claude Code's hooks still print nothing.
- **Cursor waits for its hooks.** All but `sessionStart` and `sessionEnd` run on the agent's path, so each only writes to disk and starts a detached sender; the one `stop` and `sessionEnd` start waits its turn, so a turn's last events are not left for the next session. The entries set no `timeout`: Cursor's reference gives it in seconds and other sources in milliseconds, so they keep Cursor's default.
- **Not captured:** cloud agents, which run no user-level hooks; Tab completions; reads, searches and MCP tools.

To check on the first captured session, before Cursor counts as supported: what a shell result holds and whether it has an exit code; which field names a written file; whether a subagent's tool events carry its parent's `conversation_id` or one of their own (with their own, they would form a session with no prompt); that `stop` carries token counts on the release installed; and which model names Cursor reports. Until then `VERIFIED_VERSIONS` lists no Cursor release.

**Findings from real traffic**

The adapters were first written from documentation and then corrected against captured sessions. The differences that mattered:

- **Claude Code 2.1.290** sends its environment block (working directory, branch) as a `<system-reminder>` in the first user message, not in the system prompt. The first system block is a billing header.
- **Codex 0.157** sends tool definitions as an `additional_tools` input item and instructions as developer messages. The top-level `tools` and `instructions` fields are absent.
- **Codex runs commands by writing JavaScript** for a custom `exec` tool, such as `tools.exec_command({cmd: "pytest -q"})`. The adapter extracts the shell commands from the script.
- **Codex edits files from the shell**, with heredocs and redirects, at least as often as with `apply_patch`. Files written this way count as edit signals; heredoc bodies are not read as commands.
- **Codex exit codes are not guaranteed.** One appears only when the model's script prints it. See Test detection under Status model.
- **Codex sends a `turn_id`** in `client_metadata` and in the turn metadata header that is stable across the calls of one turn. The worker now uses it: a call with the open turn's ID never opens another turn, and a new ID opens one even when the prompt sits beside a tool result, as it does after an interrupt. A two-prompt session on 0.160.1 confirmed it: the four calls of the first prompt shared one ID and the three calls of the second shared another.
- **Codex 0.160.1 reports a command's result differently, and tests went undetected.** Its scripts print the whole result object, `text(await tools.exec_command({…}))`, so the output arrives as JSON holding `exit_code` and `output`, where 0.157 printed the output and a trailing `exit_code=0`. One script also patched a file and ran the tests in the same call. The worker read neither: two passing test runs produced no signal and the task stayed In progress. It now reads the result object, takes a script as failed if any of its commands was, and counts the patch as an edit even when the command after it fails. Request shape, session headers and the `/codex` route were otherwise unchanged from 0.157; two headers are new (`x-codex-beta-features`, `x-codex-window-id`).
- **LiteLLM hands callbacks a non-dict headers object** on pass-through routes, and a dict on its own routes.
- **OpenCode 1.18.34 never reports an exit code.** A shell result is the command's output and nothing else, and on the Messages format `is_error` is set only when the tool itself threw. The adapter treats an unflagged result as unknown, not as success. See No exit code under Status model. OpenCode does know the code: its shell tool keeps it in the result's `metadata.exit`, which a plugin's `tool.execute.after` hook sees. Ambiently's plugin sends it in a header (Oct 6, 2026), and the worker applies it to the tool result with the same call ID; on 1.18.35 those IDs (`call-<uuid>`) are the `call_id`s of the request body.
- **OpenCode names no branch.** Its system prompt ends with an `<env>` block that gives the working directory but not the branch, so the branch is known only once the agent creates or switches one in the session. Branch-name task keys and resume-by-branch do not apply before that. With Ambiently's plugin the branch comes with every request, from git, and so does the repository; without it, a session whose agent never runs `git remote` is filed under its directory's name.
- **OpenCode 1.18.35 after an interrupt.** It sends the cut-off command's result (`User aborted the command` in a `<shell_metadata>` block, no output, no exit code) and then the next prompt. On Responses they are two user items, which arrive as one message; on Messages they are one user message holding both, each with a cache marker; on Chat Completions a `tool` message, then a `user` one. Text beside a tool result is never a prompt for Claude Code, which puts its own reminders there, so the prompt was folded into the interrupted turn. OpenCode puts a prompt there only after an interrupt, so for it such text is now a prompt (Oct 6, 2026).
- **OpenCode 1.18.35 compacts with a call of its own.** A summarization agent gets the conversation pasted into one message, with no tools, so it counts as an auxiliary call. The history afterwards starts with an invented question ("What did we do so far?") and the summary, then keeps the latest steps as they were; evidence from those is deduplicated by tool call.
- **The router counts what OpenCode does not.** On every 1.18.35 capture the router's tokens exceeded OpenCode's own count by exactly the requests OpenCode leaves out: the one an interrupt cut off (on Messages 3,542 input, 153 output and 6,528 cache-read tokens; on Chat Completions 1,723, 168 and 8,704), and on Responses also one the upstream failed mid-prompt, which OpenCode retried. Both kinds were billed; the router's figure is the one to trust.
- **LiteLLM reports a rejected `/v1/messages` request twice.** The callback received the request to a model the upstream refused two times, under one call ID. The worker is idempotent on that ID, so it was counted once.
- **On the free OpenRouter model, Chat Completions cached as well.** OpenCode 1.18.35 on Chat Completions read 8,704 tokens from cache on most calls, as on the other two formats: the model's provider caches without being asked. The 1.18.34 finding below, made on Meta's model, stands for providers that cache only when asked.
- **LiteLLM recorded a personal router key in place of its hash.** It hashes a custom-auth key only when the key starts with `sk-` and passes any other through as `user_api_key_hash`, so the first live run with an `awk_` key put the key itself on the stream and in `call.key_hash`, and its calls could not be tied to their person (Oct 6, 2026). The auth hook now hands LiteLLM the key's SHA-256, and the callback hashes any key value that is not already a hash before recording it. The exposed key was revoked and removed from the stream and the development database.
- **OpenCode's tools are lowercase with camelCase arguments** (`bash`, `edit` with `filePath`, `apply_patch` with `patchText`), and `opencode run` wraps a prompt that contains a space in double quotes, which the adapter removes.
- **OpenCode on Chat Completions got almost no cache reads.** With the same model and prompts, 1 of 17 main calls reported cached tokens on `/v1/chat/completions`, against 26 of 27 on `/v1/responses` and 22 of 25 on `/v1/messages`, and the session cost 2.6 to 4.9 times as much. OpenCode sends a cache key or cache markers only on the other two formats.
- **Plan traffic carries a provider account ID.** Claude Code on a Claude plan sends `metadata.user_id` in the request body as JSON holding `device_id`, `account_uuid` and `session_id`. The `account_uuid` was the same in the 2.1.290 session of Oct 5 and in all four routed 2.1.291 sessions of Oct 6, on one machine; a second machine has not been tried. The worker now stores it on the session. Codex on a ChatGPT sign-in sends an installation ID (`x-codex-installation-id`) in `client_metadata`. It also sends a `chatgpt-account-id` header, confirmed on all seven calls of the 0.160.1 session; the callback lets it through and the worker stores it on the session.
- **Claude Code sends 14,500 more prompt tokens a call behind the router, by default.** With a custom base URL it sent all 30 tool definitions in full (38,500 prompt tokens on each call); the same task without the router ran at 23,900. With `ENABLE_TOOL_SEARCH=true` the routed request carried 14 tools, one of them deferred, at 23,700 tokens, and LiteLLM forwarded the beta header it needs. The test session had no MCP servers, so loading a deferred tool through the router was not exercised.
- **Claude Code compacts with a call that looks like a main call.** `/compact` on 2.1.291 resent the conversation up to its newest user message, with the full tool list, and appended the instruction to summarize to that message. The "no tool definitions" rule missed it, and its summary was stored as the turn's last reply. The adapter now recognizes the instruction.
- **After `/compact` the history is replaced.** The next request starts with a user message, "This session is being continued from a previous conversation…", holding the summary, then the last reply, and the next prompt arrives in a message that also records the command (`<local-command-caveat>`, `<command-name>/compact</command-name>`, `<local-command-stdout>`). The prompt was first stored as "/compact / Use the Agent tool…"; the adapter now drops the command record and never reads the summary as a prompt.
- **A Claude Code subagent sends its own agent ID and no parent ID** when the main conversation started it. The simulator had sent a parent ID of `main`.
- **A resumed Claude Code session keeps its session ID,** and its reported cost is cumulative across the resumes.
- **A request the upstream rejected on the pass-through route left no record.** Codex's first request came back 429 (plan usage limit) and nothing reached the stream. The cause: LiteLLM reports an upstream error on a pass-through route only to its post-call failure hook, never to the failure event the callback listened to. The callback now implements that hook, and a rejected request is recorded as a failed call with its error (fixed Oct 6, 2026; reproduced and checked against a local stand-in that returns 429).
- **Claude Code's commits were not counted.** It writes a commit message as `git commit -m "$(cat <<'EOF' … EOF)"`; with the heredoc body set aside, the line still held a newline, and the rule that reads a git command stopped there. Found on the hook capture of Oct 6, 2026, where both commits went unrecorded; routed sessions had the same gap. Fixed the same day for both paths. `gh pr create --body "$(cat <<'EOF' …)"` was not affected.
- **A Codex script that passes its tests and then fails a git command records the test run as failed.** On 0.160.1 one script applied a patch, ran the tests (exit code 0) and tried to commit, which the sandbox refused (exit code 128). The worker takes a script as failed if any of its commands was, so the passing run was recorded as a failure and the card stayed In progress (Oct 6, 2026). Each command's result object carries its own exit code, so the fix is to judge each command by its own. Not fixed yet.
- **LiteLLM adds its own fields to the request body it hands the callback** on its native routes (`litellm_metadata`, or `metadata` on Chat Completions). The captured bodies held 61 such fields between them, among them the caller's key hash, a printed copy of the auth object, the requester's IP address and the user's email. The callback now removes every `litellm_*` field and keeps only `user_id` in `metadata` before the body is stored (Oct 6, 2026); the pipeline read none of the rest.
- **One hook event kept a day of Claude Code work off the dashboard.** On Oct 12, 2026 a command printed a JPEG; the tool event carried a NUL, which Postgres refuses in jsonb, so `POST /api/v1/hooks` failed on every batch from then on. The forwarder resends a failed batch from the front of its queue, so 3,268 events from 27 sessions waited behind that one for 24 hours while every part reported healthy; the queue was four days from its 20 MB cap, past which it is emptied. The routed path had the same flaw for a NUL in a prompt, worse for Codex and OpenCode, which resend the conversation. Half of a surrogate pair does the same in jsonb. Fixed Oct 13: such text is replaced before it is stored on both paths, the dashboard takes a batch an event at a time, the worker notes the hook events it gives up on, and a stuck queue or anything set aside turns `pnpm service status` red.

## Capture pipeline and session resolution

A LiteLLM custom callback copies each finished call onto a queue and returns; all parsing, grouping and summarizing happens in workers off the request path.

1. **Authenticate.** The harness calls the router with a short-lived identity token or a service key. LiteLLM resolves it to a user, team and org, which also drives spend attribution ([LiteLLM RBAC](https://docs.litellm.ai/docs/proxy/access_control)).
2. **Forward.** LiteLLM sends the request to the upstream provider and streams the response back unchanged.
3. **Capture.** A `CustomLogger` implementing `async_log_success_event` and `async_log_failure_event` builds a call record. Model, tokens and cost come from `standard_logging_object`; request headers come from `litellm_params.proxy_server_request.headers` ([pattern used for Codex sessions](https://github.com/BerriAI/litellm/issues/29978)). The record goes onto a Redis Stream. The request and response bodies are masked and staged in object storage; the worker stores what the call added, encrypted under the org's key, and removes the staged copy (see Payload storage below).
4. **Resolve the session.** A worker runs the matching harness adapter to get harness, session ID, agent ID and parent agent ID, then upserts the session.
5. **Detect turns.** A call whose newest message is user-written text, not a tool result, starts a new turn. The worker stores that text as the turn's prompt.
6. **Extract signals.** The worker parses tool calls and results added since the session's last processed call: test runs and outcomes, file edits, commits, branches, pushes, PR URLs and deploy commands.
7. **Publish events.** Turn and signal events go to the task engine, which handles segmentation, summaries and status.

**Requirements**

- The callback fails open. It never raises into the request path; if the queue is down it buffers to local disk, then drops and counts what it drops.
- Privacy fails closed. If a body cannot be checked for secrets it is not stored or queued; the call is still recorded with its tokens and cost, and counted as withheld.
- Callback work on the request path stays under 2 ms at p99.
- Records are idempotent on LiteLLM's call ID, so retries and replays never double count.
- Parsing is incremental. Harnesses resend the whole conversation each call, so each session keeps a high-water mark (message count plus a hash of the last message) and only new messages are parsed.
- Subagent calls attach to their parent session through the agent ID headers and roll up into the parent's task by default.
- Auxiliary calls a harness makes on its own (titles, compaction, prompt suggestions) count toward cost but never start turns. Adapters classify them by request shape, such as no tool definitions and a short output limit.
- A pre-build spike confirms the callback receives full bodies and headers on `/v1/messages` and `/v1/responses`, streaming and non-streaming, since LiteLLM serves those routes through different handlers. **Done Oct 2026:** confirmed on both routes. Streamed Anthropic responses reach the callback in OpenAI chat format. Pass-through routes deliver bodies and headers but no parsed response or usage (see Harness integrations).

**Payload storage**

- **Staged, then stored.** The callback cannot tell which org or session a call belongs to, so it only stages the full bodies, masked, under `staging/<day>/`. The worker resolves the org and session and records the payload's pointer inside the same transaction that records the call. It writes the payload once that transaction has committed, so a slow bucket never holds a session's lock, and then removes the staged copy. If the worker stops between the commit and the write, the call is redelivered, found to be a duplicate with a pointer and no object, and its bodies are stored whole from the staged copy.
- **One decision.** Whether a call continues the one before it is decided once, when the conversation is parsed; storage follows that decision. The session keeps a single position per agent that serves both.
- **Only what the call added.** A durable payload holds the conversation items the call's agent gained since its previous stored call, plus any large request field (system prompt, tool definitions) that changed, and a pointer to the payload it continues. A call whose history was rewritten (a compaction, a rewind), that arrived out of order, or that the harness made on its own is stored whole. Each agent in a session, the main conversation and each subagent, is its own chain.
- **Rebuilding.** The full request of a call is rebuilt by walking its chain back. Once retention has removed the start of a chain, later payloads still give what each call added; the rebuilt request is then marked incomplete. This is intended: under whole-payload storage a late call would have kept old messages past their retention.
- **Layout.** `payloads/<org>/<day>/<call id>.json.gz.enc`, in a directory or any S3-compatible bucket.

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
- **Input.** A capped digest of about 1,500 to 3,000 tokens: the current title and description, new user prompts (each cut to 1,000 tokens) with the agent's closing reply to each (cut), the last assistant message (cut), the names of signals since the last summary, and the repository and branch. Never the full transcript.
- **Model.** A small model chosen per org, called through the same LiteLLM proxy under a system key so its cost is tracked as overhead, separate from task cost. The request asks for no reasoning. Its calls return through the capture pipeline like any other; the worker records one as overhead, and nothing more, only when it carries the overhead tag and was made under the system key, since any caller could send the tag.
- **Output.** A JSON object validated against the schema below; invalid output is retried once, then the previous summary stays. Output cut off at the output limit is not retried, because the same request would be cut off again.
- **Edits win.** When a user edits a title or description, that field locks. Later summaries appear as a "suggested update" the user can accept.

| Field | Type | Rule |
| --- | --- | --- |
| `title` | string, 80 characters max | Imperative verb phrase, such as "Fix flaky login test" |
| `description` | string, 400 characters max | Goal, approach and current state, in up to 3 sentences |
| `is_new_task` | boolean + confidence 0 to 1 | Returned only when the engine asks |
| `proposed_status` | enum | Must cite at least one signal for Tested, Completed or Deployed |
| `evidence` | list of signal IDs | Shown on the card as "why this status" |
| `keywords` | up to 8 strings | Used to match planned tasks |

**Findings from the summarizer's first real run (Oct 6, 2026)**

- **A reasoning model used the whole output limit thinking.** None of the first run's eight calls returned JSON, and seven ended at the 400-token limit. Raising the limit to 1,500 did not help and took about 50 to 85 seconds a call; asking for no reasoning returned valid JSON in about 4 seconds and 120 tokens.
- **Overlapping sweeps summarized one task twice.** A sweep that outlasted the 15-second interval let the next one pick up the same task. Each sweep now claims a task before calling the model.
- **With only the last assistant message, the model invented the approach.** The flaky-test session froze the clock; the first summary described a retry with backoff. Adding the agent's closing reply for each new turn fixed that description.
- **Still wrong: Questions.** A read-only question was titled "Fix rounding helpers…" and described a cleanup that never happened. The digest does not say that nothing was edited. This is a judgment change, so it waits for the labeled set (step 21).
- **The proxy returned no cost header for a zero-cost call.** `x-litellm-response-cost`, which the worker reads for each summary's cost, was absent on the free model. Whether it appears on a priced model is unconfirmed.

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
- **No exit code.** Some harnesses do not report one (see Findings from real traffic); OpenCode's does through Ambiently's plugin, and a code a plugin reports counts as if the harness had sent it. A run then counts as a pass only when its output says so, such as "OK" or "212 passed", and shows no failure. With neither an exit code nor such output, no test signal is recorded. The same holds for git and `gh` steps: a commit, push, PR or merge counts only when its output shows it (the commit line, an accepted ref, the PR URL, "merged"). A deploy command prints nothing that proves success, so without an exit code it is not recorded.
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
- **Empty state:** "Plan a task, or paste a goal and let Ambiently draft them."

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

As built (Oct 6, 2026): Teams and members (without identity-provider groups), the repository map with suggestions, the auto-status rules, the Completed definition, prompt visibility, the Unattributed queue and the audit log. Org admins also add people by hand, with the LiteLLM user that ties traffic to them, until sign-in exists. Each page opens with a sentence on current behavior; previewing the effect of a change before saving is not built. A team admin sees only the teams they administer and the queue for those teams; people and the audit log are for org admins; to anyone else Settings is not there.

### Dashboard only

With `AMBIENT_DASHBOARD_ONLY=1` the dashboard runs by itself, to look at what is already recorded or at the sample data.

- **Nothing runs beside it.** `pnpm service start` leaves out the proxy, the worker, the webhook tunnel and the menu bar item, and turns off any that are on, now and at login. The dashboard applies the migrations in the worker's place, and Redis is not needed.
- **It takes nothing in.** Hook events, enrollments and deliveries from Jira and monday.com are refused with a 503, before anything is read or stored. The hook forwarder keeps events it could not send, up to its 20 MB, so they arrive once the setting is off. The install line says that the dashboard is not connecting machines, and changes nothing.
- **It says so.** Every page carries a note, Setup shows no install command, and `pnpm service status` counts the Claude Code events kept on this machine.
- **Agents pointed at the proxy fail while it is off**, so `start` names the ones on this Mac and how to put them back.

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
- Admins create labeled keys for service accounts and CI; keys show last use and can be revoked in one click. People never create keys; a developer on a plan has one issued for them (see Sign-in and onboarding).
- Deprovisioning through SCIM disables the user, stops their token refresh, revokes their plan key and any service keys they own and reassigns their open tasks to the team admin. Past tasks keep their history.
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
- Long-lived keys remain only for service accounts, CI and developers on a plan (see Plan sign-ins below).
- Offboarding is automatic. Once SCIM disables a user, the helper can no longer refresh, and the last token expires within its lifetime (8 hours by default). A plan user's key is revoked in the same step.
- **This design does not fit subscription sign-ins.** In Claude Code an active `apiKeyHelper` replaces the developer's plan login, and that traffic is then billed per token to whoever owns the upstream key ([Claude Code docs](https://code.claude.com/docs/en/llm-gateway)). A developer on a plan has to send their identity in a static custom header instead, which cannot be refreshed. Plans are in scope for v1 (decided Oct 6, 2026), so v1 ships two paths: the token helper for API-key traffic, and the plan path below.

**Plan sign-ins (decided Oct 6, 2026; revised the same day)**

A developer on a plan is identified by the provider account their harness reports. Every plan user's harness sends the same org-wide enrollment token, so the configuration is identical on every machine and can be pushed by device management with nothing per person in it. This replaces the first decision of the day, a router key per person with the account ID as a check on it.

- **Access: the org's enrollment token.** One token, sent as `x-litellm-api-key`. It shows that the caller belongs to the org and nothing more. On plan traffic the developer's own subscription pays, so the token protects no spend; it must only ever reach routes that forward the caller's own provider sign-in.
- **Identity: the provider account ID.** Claude Code and Codex report it on every call (see Findings from real traffic). The worker looks up which person the account is tied to. A call from an account tied to nobody is counted and waits in the Unattributed queue, told apart from the others by its account.
- **Tying an account to a person.** The install command reads the account ID and the email from the harness's own sign-in and registers them with the dashboard. A person the org does not know is added, to its first team, as a member with no org role. An admin can tie an account from the Unattributed queue instead. Either way the account's earlier calls become that person's.
- **What this trades away.** The account ID and the email are both taken on the caller's word. Anyone holding the token could send calls under a colleague's account ID, or register an account under a colleague's email, and forge who did what. Each registration is in the audit log with its source, and an account can belong to one person only, but nothing verifies either claim.
- **API-key traffic is not covered by the enrollment token.** There the org pays, so each person needs a key of their own: a personal router key (below) until the token helper exists.
- **Lifecycle.** A disabled person's accounts stop resolving at once. The token itself is rotated by changing it on the proxy and re-running the install command or re-pushing managed settings.
- **Hooks are the exception to identical configuration.** The hook token is per person (see Hook authentication), so the hook part of the configuration differs on each machine. Device management can push the router settings, but each person still runs the install command once to get hooks.

**Onboarding paths**

| Path | Who | What the user does | How it works |
| --- | --- | --- | --- |
| Managed, silent sign-in | Employees on company laptops whose identity provider offers device-level single sign-on, such as Okta or Microsoft Entra | Nothing | Device management or Claude Code server-managed settings deliver the router URL, the token helper, and a required plugin carrying the hooks and MCP server. Device management delivers user-level Codex config. The helper gets tokens from the device's existing sign-in |
| Managed, browser fallback | Company laptops without silent sign-in | One browser sign-in on first use | Same delivery; the helper opens the browser once |
| Unmanaged | Contractors and personal laptops | One install command; a browser sign-in too for API-key traffic | The command writes user-level Claude Code and Codex config, installs the helper and plugin, signs in, and prints the user's team board. As built for plan sign-ins: one command, no sign-in, no helper or plugin (see As built below) |
| Machine certificate | Single-user machines where any sign-in is unwanted | Nothing | Device management installs a client certificate. An ingress in front of LiteLLM verifies it, and a custom auth hook maps it to the machine's assigned user. It identifies a machine, not a person |

**As built (Oct 6, 2026)**

- **The install command.** `curl -fsSL <dashboard>/install | sh -s -- --token <enrollment token>` fetches one dependency-free Python script, `installer/connect.py`, which the dashboard serves as it is in the repository. It finds Claude Code and Codex, checks how each is signed in, writes each one's user-level configuration (backed up first), registers the accounts, and can wait for a first request to confirm. `connect.py disconnect` undoes it. It applies what real sessions taught without asking: tool search on for Claude Code, the `/codex` route for a ChatGPT sign-in, and nothing written where an `apiKeyHelper` or API key would replace the plan sign-in. API-key sign-ins and OpenCode are detected and left alone for now.
- **Setup page.** Shows each person the command and the accounts tied to them with what the router last saw from each. The admin view of who has not connected is not built.
- **First run.** A deployment with no org sends every page to a welcome screen, where the first person to open it creates the org, becomes its owner and names the first team. The worker consumes nothing until then, so calls that arrive early wait on the stream. The same screen then shows the install command and proposes, for each repository already seen, the team whose people did most of the work there. With the development sign-in, it also offers the sample data: a made-up company with four teams and tasks in every state, loaded without calling a model. Every page then says it is a sample, no machine can be connected to it, and creating the org deletes it.
- **Compose makes its own secrets.** The first start generates the payload master key, database and storage passwords, the LiteLLM master key, the enrollment token and the system key into a volume; nothing has to be put in `.env`. Compose defaults to plan sign-ins.

**What users never decide**

- **Team.** Admins map repositories to teams, and the router uses the repository being worked on. People on several teams never switch keys or pick a team; in native JWT mode the helper can select the team per request with LiteLLM's `x-litellm-team-id` header.
- **Tasks.** Created automatically; planning is optional.
- **Hooks.** Installed by the install command with `--hooks-only` and fail-open, so a failing hook never blocks work. For remote control sessions they are the only capture; as enrichment of routed sessions they are not built (step 27).

**Keeping traffic on the router.** Claude Code's managed settings restrict which API providers a machine may use and turn off traffic that skips the gateway, so usage can't bypass tracking. Remote control does not work through the router, so an org that turns this on gives up remote control; developers who need it are tracked by hooks instead.

**Personal router keys (built Oct 6, 2026)**

For harnesses the org's provider keys pay for, OpenCode first, each person needs a router key of their own. Until the token helper exists, a person signed in to the dashboard creates one per machine on the Setup page; it is shown once, inside the install command that uses it (`--key awk_…`). The enrollment token cannot mint one: anyone may hold that token, and these keys spend the org's money.

- **Stored as a hash.** The dashboard keeps the key's SHA-256 in `api_key`, the hash LiteLLM records for every call, so the worker finds the call's person the way it finds any key's. The alias holds the prefix only.
- **Vouched for by the dashboard.** The router's auth hook (`router/dev_auth.py`) asks `POST /api/v1/router/verify-key`, proving itself with the system key, and remembers a good answer for a minute and a refusal for ten seconds. A key the dashboard does not vouch for is refused, and so is any key while the dashboard cannot be asked: unlike tracking, this fails closed. LiteLLM is handed the key's hash, never the key (see Findings from real traffic).
- **Revocable.** A person revokes their own keys on the Setup page, an org admin anyone's, and disabling a person revokes all of theirs; the router stops taking a revoked key within a minute.
- **What the install command does with it.** It checks the key with the router, points OpenCode's `anthropic` and `openai` providers at the router with it (Messages and Responses, never Chat Completions), and writes Ambiently's plugin. It warns when OpenCode is a release older or newer than those checked, and when another provider in `opencode.json` reaches the router over Chat Completions.

**Hook authentication (decided and built Oct 6, 2026).** Every hook event carries a per-person hook token. The install command, which already registers each person, asks for one when it registers them with `--hooks-only`, or on a machine with Cursor, and writes it to `~/.ambient-work/hooks.json`, readable by that user only. It replaces the org-wide hook token named in earlier drafts.

- **Append only.** The token (`awh_…`) can add hook events at `POST /api/v1/hooks` and nothing else: it cannot read, cannot make model calls and is not a LiteLLM key. The dashboard stores only its SHA-256 hash, in `hook_token`.
- **One per install.** Each run of the install command gets its own token, named after the machine, so one machine can be revoked without the others. The Setup page lists a person's machines with their last event and a Revoke button; an org admin can revoke anyone's, and disabling a person revokes all of theirs. A revoked token, or one whose person is disabled, is refused at once.
- **It names the session's person.** A remote control session has no model traffic to check against, so its hook events open the session themselves, owned by the person the token names. A leaked token can therefore create sessions, but only in that one person's name, and only until it is revoked.
- **Routed sessions keep their own identity.** Hook events for a session the router has already seen are dropped and counted, as are events for a hook session whose token names someone else. Accepting them from the session's own person, as enrichment, comes with step 27.
- **Same trust as the registration.** The token is issued on the strength of the install command's registration, which is self-reported (see Plan sign-ins), so it decides whose a session is, never whether anything is allowed.
- **No provider account needed.** A machine with only Cursor has no Anthropic or OpenAI account to tie: Cursor signs in to Cursor. The registration then carries the email alone (from Cursor's sign-in, or `--email`) and asks for a hook token, and the dashboard accepts it without accounts only when it asks for one. Holding the enrollment token already allowed registering any email with an account ID nobody checks, so this adds no new reach.

**Setup confirmation.** The dashboard's setup page marks each harness connected when a user's first model call and first hook event arrive, and shows admins who hasn't connected yet.

**Rollout.** Browser sign-in, token exchange and the install command ship in the internal alpha. Silent device sign-in, the required plugin and certificate sign-in follow in the partner beta.

## Task ownership and attribution

Every call is tied to a person automatically, because each token or key resolves to exactly one user and one team; sessions and tasks inherit that identity. The rules below cover the cases where a key alone is not enough.

**Every request resolves to its org, person and project (decided Oct 6, 2026).** A request, whether a routed model call or a hook event, need not carry the three itself, but the product must work out all three for each one.

| Request | Org | Person | Project |
| --- | --- | --- | --- |
| Routed call on a plan sign-in | The org the enrollment token belongs to | The provider account ID the harness reports | The repository, from the working directory and git output in the conversation |
| Routed call on a personal router key (OpenCode) | The org the key belongs to | The key's person | The repository the plugin reports from git, with the branch |
| Routed call on an API key | The org the key belongs to | The key's user; for CI, the `x-ambient-work-actor` header | The repository, as above |
| Hook event | The per-person hook token | The per-person hook token | The repository, read from git by the forwarder on each session start and prompt |

- **The project is the repository,** named by its git remote (`acme/payments-api`), which is what `team_repo` maps. Nothing has to be committed to a repository to identify it, and no credential is ever committed to one (see Hook authentication).
- **No defaults.** A request whose org, person or project cannot be worked out is still recorded, and a model call is never refused or delayed for it. Nothing fills the gap by assumption: the activity stays visibly incomplete, and an unknown person waits in the Unattributed queue, until it is resolved. A working directory with no git remote has no project, and its session goes to the person's default team.

Where the build falls short of this (checked Oct 6, 2026):

- **Calls whose body never reaches the worker resolve no project.** This happens when the callback withholds a body it could not check for secrets, or when the staged copy is gone. Their person is resolved since Oct 6, 2026. Before that fix the worker picked a harness adapter only from the body, so it never read the plan user's account, and re-attribution could never give such a call to anyone. Now the callback lifts Claude Code's `account_uuid` into the call record, as it already passed Codex's `chatgpt-account-id` header, and the worker picks the adapter and reads the account from the record alone.
- **Under the kill switch the project is not resolved.** The body is never parsed, by design; the org and person still are (see Risks and open questions).
- **A call no adapter can place in a session** is counted with no project.
- **The org is resolved by assumption when the key names none:** the deployment's first org. That is correct while a deployment holds one org, which is how self-hosting runs. Plan traffic always takes this path until the enrollment token is a real key issued under its org (step 10).
- **A call's team came from its person, not its project,** until Oct 6, 2026, so calls a person made in another team's repository were recorded under their own team. Now a call takes the team of its task's board whenever its task's totals are recomputed (`rollupTask` in `services/worker/src/tasks.ts`). That includes calls given to a person later from the Unattributed queue.
- **Hook events from Codex** are not built (step 16).

1. **Calls.** Each call takes its user from its identity token or service key. Its team is the one whose board its work is on: its task's team, which is the repository's team unless the work is linked to a planned task on another board. Until a call has a task, it takes the team its key or person names. A session takes the user of its first call. Which team's billing container paid for a call is recorded separately (see Billing alignment and reconciliation).
2. **Owner.** An automatic task is owned by the user whose session opened it. A planned task is owned by its assignee; when someone else's session links to it, that person becomes a contributor, not the owner.
3. **Contributors.** Everyone whose sessions link to a task is listed on the card. Cost per contributor is exact, summed from their own calls, not allocated.
4. **CI and service keys.** CI jobs send the person who triggered them in an `x-ambient-work-actor` header, for example the GitHub Actions actor. The router maps it to a user through linked GitHub accounts. Without that header, the team owns the task and the assignee shows as "CI".
5. **GitHub identity.** Users link their GitHub account once, and the router records their verified commit emails. Commits, PRs, reviews and deploys then map to org users, which is what lets PR and deploy signals land on the right person's card.
6. **Nothing is dropped.** Calls from keys with no user, and GitHub events from unknown authors, go to an "Unattributed" queue for team admins. Mapping an identity there re-attributes its past activity. As built: the queue groups such calls by the LiteLLM user or key they came with. Mapping a group to a person in a team gives that person its calls and sessions, opens the tasks those sessions would have opened (a task the work already had in a mapped repository gets its owner), and makes later traffic from the same user or key resolve to them. GitHub events are not handled yet.
7. **Shared-key detection.** A personal key used in concurrent sessions from different machines is flagged to admins, since sharing a key breaks per-person attribution. Plan users share one enrollment token by design and are told apart by provider account, so this applies to personal keys only.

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
| `org` | name, SSO config, retention days, wrapped payload key, kill switch, summarizer and planning models, contracted rates, subscription cost policy | Tenant root |
| `team` | name, key prefix (`PAY`), LiteLLM team ID, IdP group, prompt visibility level, auto-status rules, cost center, mapped repositories | Owns tasks |
| `billing_container` | team, provider, container ID (workspace, project, inference profile), credential reference | One per team per provider |
| `user` | email, name, SCIM ID, LiteLLM user ID, linked GitHub account, verified commit emails, bound provider account IDs, assigned machine certificates | Can belong to many teams |
| `hook_token` | user, token hash, machine label, last used, revoked | One per install of the hook forwarder. Append-only; names its person, decides nothing else |
| `hook_event` | user, harness, external session ID, kind (session start, prompt, tool, stop, session end, usage), event ID, masked data, fired at, received at, attempts | Waiting for the worker; deleted once handled. Payload-class data |
| `provider_account` | user, provider (Anthropic or OpenAI), account ID, source (install command or admin) | Which person a plan sign-in belongs to. Self-reported; decides attribution, never access |
| `membership` | user, team, role | Role per team; org roles stored on `user` |
| `api_key` | user, team, LiteLLM key alias, key hash, harness label, last used, revoked at | Service accounts, CI, developers on a plan, keys an admin mapped to a person from the Unattributed queue, and personal router keys (`awk_…`, alias holding the prefix only); raw key never stored |
| `session` | user, team, harness, harness release, external session ID, inferred flag, capture path (router or hooks), provider account ID, repo, branch, high-water mark | One harness conversation |
| `call` | LiteLLM call ID, session, user, agent and parent agent IDs, billing container, model, provider, route (the wire format it came in on), input, output, cache-read and cache-write tokens, estimated cost, reconciled cost, cost state, latency, status, auxiliary flag, overhead kind, the LiteLLM user as received, the provider account reported, payload pointer | One model request |
| `turn` | session, task, sequence, the harness's own turn ID, prompt pointer, start and end | One user prompt and its agent work |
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
- Built outside that scheme, each on a credential of its own: enrollment for the install command (`/api/v1/enroll`, the enrollment token), hook events (`/api/v1/hooks`, a hook token) and the router's personal key check (`/api/v1/router/verify-key`, the system key).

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

**Harness hooks and telemetry**

- A hook endpoint (`POST /api/v1/hooks`, built for Claude Code) takes the events the install command's forwarder sends from Claude Code's command hooks (session start, prompt submit, tool use, stop, session end), and the model requests it reads from the session's transcript; Codex's lifecycle hooks will go through the same forwarder. On routed sessions they are optional and give exact turn boundaries and test outcomes sooner than transcript parsing. On remote control sessions they are required, because they are the only record (see Remote control sessions under Harness integrations).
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

- **No-storage mode.** With payload retention at 0, bodies pass from the callback to workers in memory, get parsed, and are discarded. Only summaries and signals persist; the trade-off is that tasks cannot be re-segmented or re-summarized later. As built: the worker writes no payload for such an org, and the prompt and reply text it keeps for the summarizer is cleared within the hour. Whether bodies travel in memory or through a staged copy is a deployment setting (no directory or bucket configured means in memory), not the org's.
- **Redaction.** Secrets (API keys, tokens, private keys) are masked by pattern and entropy checks before storage and before summarization. Summarizer output is scanned again. Optional PII masking can use LiteLLM's Presidio guardrail.
  - **What is masked.** Private key blocks; AWS, GitHub, Slack, Google and Stripe keys; `sk-` keys; JWTs; bearer tokens; passwords in URLs; and the value assigned to a name such as `password`, `secret`, `token` or `api_key` when that value has letters, digits and enough entropy to look generated. A masked value reads `[REDACTED:<kind>]`, so the same input always masks the same way and session hashes stay stable.
  - **Where.** In the callback, on every string of the request, the response and the error, before anything is stored or queued. In the worker, on prompts, replies and signal details it writes (replays and tests bypass the callback), on the digest before it goes to the summarizer, and on what the summarizer returns. What counts as a secret is defined once, as data, in `packages/redaction/rules.json`; the callback and the worker each load that file, and both run the vectors beside it.
  - **Known limits.** A password with no digit, or one that is not assigned to a telling name, is not caught. A generated-looking value assigned to a name that merely contains `token` or `secret` is masked even when it is not a secret. Both are to be tuned against the labeled set.
- **Summarizer residency.** Orgs can pin the summarizer to a specific provider and region, or to a self-hosted model, so content never leaves approved providers.
- **Encryption.** TLS 1.2 or later in transit; AES-256 at rest with a separate key per org in the cloud KMS; customer-managed keys for enterprise. As built: each org gets a random 256-bit key the first time it stores a payload, kept on the org row wrapped by a master key; each payload is sealed with AES-256-GCM and bound to its storage path, so it cannot be read under another org's key or moved between orgs.
- **Retention sweep.** Hourly, per org. Payload objects go by day once the whole day is past the payload retention; the prompt and reply text on `turn` go at the same age; `call` rows go after the metadata retention, with task and contributor totals kept as they were rolled up. Staged bodies no worker claimed go after two days. Known limit: a task still receiving calls after its oldest calls have been deleted would have its totals recomputed from the calls that remain.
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
| Operability | Metrics and alerts | Queue lag, callback errors, dropped records, summarizer latency and spend, exported to Prometheus. As built: `/metrics` on the callback (inside the proxy) and on the worker, and alert rules for dropped records, callback errors, an unreachable stream, withheld bodies, an unsupported LiteLLM release, a missing worker, queue lag over 60 seconds, dead letters, a failing summarizer, overhead above 1.5% of routed spend, and a kill switch left on |
| Compatibility | Harness drift | CI runs end-to-end tests for each supported harness (Claude Code, Codex, OpenCode, Muse Code, Grok Build, GitHub Copilot) against each new release weekly, since headers and body fields change over releases. Built for OpenCode (Oct 6, 2026): `deploy/compat-opencode.sh`, run each Monday by `.github/workflows/compat.yml` |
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
3. **Kill switch.** One setting reduces the router to plain pass-through with cost capture, stopping summaries, status changes and hook responses without touching model traffic. As built: a flag on the org, set with `pnpm kill-switch on` and written to the audit log. While it is on the worker records each call with its user, team, tokens and cost and does nothing else: the body is not parsed and not stored, no session, turn, task or status change is made, and no summary is requested. The dashboard says that tracking is paused. Work done while it is on does not become tasks afterwards.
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

Each diamond is a gate; the next phase starts only when its criteria hold for two consecutive weeks. As of Oct 6, 2026 the capture spike has run and passed informally (see Implementation status); the internal alpha has not started, and no gate has been formally assessed. The work between here and each phase is listed step by step under Remaining work, in order. After GA: two-way Jira and Linear sync, GitLab support, and a decision on a hosted offering.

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
| Plan users are identified by an account ID and email nobody verifies | A colleague holding the org's token could forge who did what | Every registration audited with its source; an account belongs to one person; spend is never at stake, since the plan pays; per-person keys kept for API-key traffic. Verifying the email against dashboard sign-in would close it once sign-in exists |
| Remote control (`/rc`) does not work through the router, and many developers use it in Claude Code and now Codex | Their sessions are invisible, or they stop using the router | Hooks capture those sessions (see Remote control sessions). Tokens and cost are read from the session's transcript, whose format is undocumented; stored bodies and the steps between prompts are missing, so cards show they came from hooks |
| A personal router key leaks | Someone spends the org's provider keys in its person's name | One key per machine, shown once and stored as a hash; last use on the Setup page; revocation by its person or an org admin takes effect within a minute, and disabling a person revokes all of theirs. Budgets and short-lived keys (steps 12 and 24) narrow it further |
| The harnesses' hook payloads and transcripts are internal formats | A release breaks hook capture or its token counts without notice | Captured fixtures for each release relied on; the weekly compatibility run, OpenCode's built and Claude Code's owed |
| Silent sign-in depends on identity-provider and device-management support | Some users see a sign-in prompt | One-time browser fallback; one-command path for unmanaged machines |

**Open questions**

- [ ] Should Completed default to "PR opened" or "PR merged"? Teams can change it, but the default shapes first impressions.
- [ ] Can Muse Code be pointed at a custom base URL? Its documentation describes no provider or endpoint setting. If it cannot, it falls under the non-goal for such harnesses and could be tracked only if Meta adds one.
- [x] Is subscription-authenticated traffic in scope for v1 (Claude Code signed in with a Claude plan, Codex signed in with ChatGPT), or API keys only? **Decided Oct 6, 2026: in scope for v1.** Both were shown to work in Oct 2026 (see Harness integrations).
- [x] Subscriptions are in scope, so how are those developers identified? The token helper cannot be used with a plan login. **Decided Oct 6, 2026, revised the same day:** by the provider account ID the harness already sends, under one org-wide enrollment token, with no key per person (see Plan sign-ins under Sign-in and onboarding). The first decision, a per-user key with the account ID as a check, was given up for a configuration that is identical on every machine.
- [x] Does Claude Code's prompt caching survive the router? **Yes (Oct 6, 2026),** within a session and across sessions. The cost difference seen earlier came from tool search being off behind a custom base URL, which `ENABLE_TOOL_SEARCH=true` fixes.
- [x] How does a hook-only session name its person? Hook events carry no provider account ID, and the org-wide enrollment token names nobody. **Decided Oct 6, 2026:** by a per-person, append-only hook token that the install command gets when it registers the person and writes into the hook configuration (see Hook authentication under Sign-in and onboarding).
- [ ] Should the kill switch still resolve each call's project? Every request must resolve to its project (see Task ownership and attribution), but the kill switch is defined as never parsing a body. Either it stays an exception, or it reads the working directory alone and nothing else.
- [ ] Can one developer use both paths, routing ordinary sessions and leaving remote control sessions to hooks? `/rc` is issued after a session's base URL is fixed, so as built it is a choice per developer (`--hooks-only`); a launcher that starts remote control sessions without the router would allow both.
- [x] Why does remote control fail through LiteLLM? **Answered Oct 6, 2026:** Claude Code turns Remote Control off whenever `ANTHROPIC_BASE_URL` is not api.anthropic.com, as `claude doctor` reports. No proxy change can carry it. Whether Codex's does the same is still open.
- [ ] How do Codex's hooks get trusted? Codex runs a user or project hook only once someone has reviewed it with `/hooks`, and the install command cannot do that for them. Options: ask each person to run `/hooks` once, or ship the hooks in managed configuration, which Codex trusts without review.
- [ ] Should OpenCode keep its own provider sign-ins? The install command points OpenCode's `anthropic` and `openai` providers at the router on a personal key, so a person's own sign-in to those providers stops being used. A plan sign-in through OpenCode, as Claude Code and Codex do, has not been tried.
- [ ] Should Claude Code ever be routed to non-Anthropic models, given the field incompatibilities?
- [ ] When do we offer a hosted version, if ever, given the sensitivity of the data?
- [ ] How should shared or paired sessions be attributed when two people drive one agent?
- [ ] Do per-person cost views need an org-level opt-in for regions where works councils review monitoring tools?
- [x] Which summarizer model is the default? **Decided Oct 7, 2026:** `muse-spark-1.3-contributor`, through the proxy on the org's `MUSE_API_KEY`. The org's own choice (`org.summarizer_model`) and `AMBIENT_SUMMARIZER_MODEL` take its place.
- [ ] Must a self-hosted summarizer model be supported at launch?

## Sources

- Claude Code: [Gateway protocol reference](https://code.claude.com/docs/en/llm-gateway-protocol), [Other LLM gateways (subscriptions and gateways)](https://code.claude.com/docs/en/llm-gateway), [Monitoring with OpenTelemetry](https://code.claude.com/docs/en/monitoring-usage), [Hooks guide](https://code.claude.com/docs/en/hooks-guide)
- LiteLLM: [Claude Code quickstart](https://docs.litellm.ai/docs/tutorials/claude_responses_api), [Claude Code with a Max subscription](https://docs.litellm.ai/docs/tutorials/claude_code_max_subscription), [Connect Codex CLI](https://docs.litellm.ai/docs/proxy/client_setup/codex_cli), [Role-based access control](https://docs.litellm.ai/docs/proxy/access_control), [OIDC and JWT auth](https://docs.litellm.ai/docs/proxy/token_auth), [Custom callbacks](https://docs.litellm.ai/docs/observability/custom_callback), [MCP permission management](https://docs.litellm.ai/docs/mcp_control), [Enterprise features](https://docs.litellm.ai/docs/enterprise), [Custom model cost map](https://docs.litellm.ai/docs/proxy/custom_model_cost_map)
- LiteLLM issues: [Codex session metadata header (#29978)](https://github.com/BerriAI/litellm/issues/29978), [Claude Code fields on non-Anthropic models (#22963)](https://github.com/BerriAI/litellm/issues/22963), [Cache rates under custom pricing (#27191)](https://github.com/BerriAI/litellm/issues/27191)
- Codex: [Configuration reference](https://developers.openai.com/codex/config-reference), [Advanced configuration](https://developers.openai.com/codex/config-advanced)
- Other harnesses: [OpenCode](https://github.com/anomalyco/opencode), [Meta Model API with coding agents (Muse Code)](https://dev.meta.ai/docs/coding-agents), [Grok Build overview](https://docs.x.ai/build/overview), [Grok Build custom models](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/11-custom-models.md), [Copilot CLI with your own models](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/use-byok-models), [VS Code custom endpoint provider](https://github.com/microsoft/vscode/issues/316915)
- Billing: [Anthropic Usage and Cost API](https://platform.claude.com/docs/manage-claude/usage-cost-api), [OpenAI Usage and Costs API](https://platform.openai.com/docs/api-reference/usage/costs_object), [CloudZero on Anthropic cost data](https://docs.cloudzero.com/docs/connections-anthropic)
- Security: [Obsidian Security on LiteLLM CVEs](https://www.obsidiansecurity.com/blog/litellm-privilege-escalation-rce)
