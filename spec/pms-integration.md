# Project management integration: Jira and monday.com

Oct 14, 2026 · research notes, nothing built

Ambiently will link its tasks to the work items teams already track in Jira and monday.com. This document sets out the rule that keeps the two kinds of task apart and the one integration shape both tools fit into. For each tool it then answers the same questions: what can be created and edited, what Ambiently would write there, and how to connect. People are not linked to their Jira or monday.com accounts. Ambiently already knows whose every token task is, so neither tool is asked who spent what, and both connect on the customer's own credentials with nothing hosted by Ambiently (decided Oct 14, 2026; see People are not linked). Each repository can be tied to the Jira projects or monday.com boards its work is tracked in, which narrows what its tasks can be linked to. People signed in to Ambiently's dashboard can correct any link the automatic step made, and their corrections stick. The document ends with how it is run, operated, verified and tested, and the decisions still open.

Sources: Atlassian's documentation and its OpenAPI description of the Jira Cloud REST API (`swagger-v3.v3.json`), and monday.com's documentation and its published GraphQL schema for API version `2026-10` (`https://api.monday.com/v2/get_schema`), all read Oct 14, 2026. No call has been made against a live Jira site or monday.com account yet.

## The rule: two tasks, joined after the fact

- A **token task** is the task Ambiently makes from usage (spec: Task detection and summarization). Its title, description, status, team and cost come from the agent's traffic and nothing else.
- A **work item** is a Jira issue (Jira's interface now says "work item"; the API still says issue) or a monday.com item. It belongs to the project management tool. Ambiently keeps only a reference to it.
- An **association** joins the two. It is created only after the token task has been processed, it never changes what the token task is, and either side exists without it. One work item can have many token tasks. A token task normally has at most one work item, but nothing should forbid more.

What follows from that:

1. A work item never opens, names, splits or merges a token task. Segmentation (`assignTask` in `segmentation.ts`, `same-task.ts`) works exactly as it would with no project management tool connected.
2. A work item's status never moves a token task's status, which still moves only on evidence (spec: Status model and inference). Ambiently does not change a work item's status either, unless a team later turns that on.
3. A linked work item absorbs nothing. This differs from the spec's own Planned cards, into which an automatic task merges (spec: Task planning and linking, After linking). Neither tool is a source of planned tasks.

### Today's key matching breaks this rule once Jira is connected

`findExplicitTask` in `services/worker/src/segmentation.ts` reads anything shaped like `ABC-123` from the `x-task-id` header, the branch and the prompt (`/\b([A-Za-z][A-Za-z0-9]{1,9}-\d+)\b/`) and puts the call into the Ambiently task with that key, if there is one. `same-task.ts` skips the model's same-task question whenever a prompt contains such a string. Teams on Jira name branches and commits after issues, because that is how Jira's development panel finds them. So with Jira connected:

- A branch `pay-142-rate-limit` meant for Jira's PAY-142 puts the work into Ambiently's PAY-142 whenever a board's prefix equals a Jira project key. A new board takes the first three letters of its repository's name (`freePrefix`: `payments-api` → `PAY`), and a Jira project for the same code is likely to have a similar key, so the two will often be equal. The token task is then decided by the Jira key, which is exactly what the rule forbids.
- Every prompt that mentions a Jira issue skips the same-task question and falls back to the branch-and-30-minute rule.

Before a Jira site can be connected: a key whose prefix is a connected Jira project's key is evidence for an association and nothing else, never input to `findExplicitTask`; and `same-task.ts` skips the question only for keys that name an existing Ambiently task. Keeping board prefixes clear of connected Jira project keys would be a second guard, not a replacement.

monday.com items are referred to by a plain number (the item ID), which that pattern does not match, so monday.com adds no collision. Its references are still evidence only, read by the association step and by nothing in segmentation.

## One integration, two adapters

Ambiently has one integration with one set of tables, one association step and one set of screens. Each tool gets an adapter that does the same six things:

1. **Connect** an org to a Jira site or a monday.com account with a credential that is not a person's.
2. **Mirror work items**: keep a small reference copy (title, URL, normalized status, assignee names, container) of the items Ambiently links to or might suggest.
3. **Read references** from text: Jira keys or monday.com item IDs in branches, commit messages, pull request titles and prompts.
4. **Find candidates** for a token task: open items in the Jira projects or monday.com boards tied to its repository (see Tying a repository to its Jira project or monday.com board) whose titles are close to the token task's, and a text search.
5. **Write one link** on the work item, pointing at Ambiently's page for that work item with its total tokens and cost.
6. **Receive changes** through the tool's webhooks, verified and normalized, with polling as a backstop.

Creating a work item from a token task ("Create in Jira", "Create in monday.com") is a seventh, optional operation; it fits the rule because the token task already exists.

GitHub Issues is a third adapter of the same shape; it, and how token tasks link to commits and pull requests, is in `spec/github-integration.md`.

### How the two tools map onto it

| Concept | Jira Cloud | monday.com |
| --- | --- | --- |
| Tenant | Site, identified by a cloud ID | Account, identified by an account ID and slug |
| Container | Project, with a key (`PAY`) | Board, inside a workspace; items sit in groups |
| Work item | Issue (subtasks, epics as parents) | Item (subitems) |
| Reference people write | Issue key `PAY-142`, in branch names by Jira's convention | Item ID, a long number, in pull request titles or descriptions by monday.com's GitHub integration |
| Status | One status field per workflow, with a status category: To Do, In Progress, Done | Status columns with free labels per board; each label is or is not `is_done` |
| Assignee | One `assignee` field | Any number of people columns, each holding several people or teams |
| API | REST v3, Atlassian Document Format for rich text | GraphQL, versioned by quarter (`API-Version` header) |
| Org credential | The customer's own service account, OAuth 2.0 client credentials | The customer's own service user (in the schema, undocumented) or a dedicated member's personal token |
| Link back to Ambiently | Remote link, updated in place by `globalId` | A link column on the board |
| Hidden app data on an item | Issue properties | None |
| Changes | One webhook per site, filtered by JQL | One webhook per board per event |
| Rate limits | Points per hour, bursts per second, writes per issue | Complexity per minute, calls per minute and per day (1,000 a day on Basic and Standard) |

### Where they cannot be the same, and how the shared model absorbs it

- **Status.** Ambiently stores a normalized status category: `todo`, `in_progress`, `done`, plus `open` for a tool that only says not done. Jira gives all three; monday.com gives `done` or `open`. The tool's own label is kept beside it for display. Nothing in Ambiently branches on a label.
- **Which field is which.** On Jira, status and assignee are fixed fields. On monday.com a board can have several status and people columns, so each connected board stores which column is its status, which is its assignee and which takes Ambiently's link. An admin picks them when connecting a board; Ambiently suggests the first of each type.
- **Assignees** are a list of names in the shared model, kept for display; Jira's always holds one person or none.
- **References.** Jira keys are readable and conventionally in branch names; monday.com item IDs are bare numbers and conventionally in pull requests. A number in a branch could be anything, so every candidate from either tool is looked up and accepted only if it is a work item in a connected container.
- **Hidden data.** Only Jira has it, so nothing depends on it. Ambiently keeps the association in its own tables for both tools.
- **Rate limits.** monday.com's daily call cap is the tighter constraint, so the shared design is webhook-driven, batches lookups and refreshes links on a debounce for both tools.

### People are not linked (decided Oct 14, 2026)

Ambiently already knows the person behind every token task, from the provider account, key or hook token each call carries (spec: Task ownership and attribution). Token spend per person is tracked without Jira or monday.com, so neither tool's accounts are linked to Ambiently's people. Linking would only have fed one suggestion, that the token task's owner is a work item's assignee. It would have cost a sign-in for every person, a hosted service holding Ambiently's own Atlassian and monday.com apps (both tools require an app's client secret to sign anyone in), and Atlassian's weekly reporting of every stored account ID. Assignees are kept only as names on the reference copy.

What the research found, in case this is revisited:

- **Jira** identifies each person by an `accountId` shared across all of Atlassian. Emails are hidden by profile visibility by default, and "for Jira, fields that are hidden are not included in the returned user object". The endpoints that ignore visibility (`/rest/api/3/user/email` and `/user/email/bulk`) are for Forge apps and Atlassian-approved Connect apps only. The Organizations REST API returns `accountId` and `email` for an org's managed accounts, given an org admin's key. An OAuth 2.0 (3LO) app reads only the consenting person's own `account_id` and `email`, from `https://api.atlassian.com/me`.
- **monday.com** returns every user's `email` under `users:read`, and `users(emails: [...])` looks people up by exact address.

## Jira

### Creating and editing issues

Everything a person can do to an issue is in REST API v3, and every write is checked against the project permissions of whoever the credential acts as: "the permissions held by the user an app is acting for always constrain the app, regardless of the app's scopes." The classic scopes below are enough; Atlassian also offers finer-grained ones (`write:issue:jira`, `write:issue.remote-link:jira` and so on).

| Operation | Endpoint | Jira permission | Scope | Notes |
| --- | --- | --- | --- | --- |
| Create | `POST /rest/api/3/issue` | *Browse projects*, *Create issues* | `write:jira-work` | Required fields differ by project and issue type; read them first from `GET /rest/api/3/issue/createmeta/{projectIdOrKey}/issuetypes`. `description` and multi-line custom fields take Atlassian Document Format (ADF), not plain text. Subtasks set `parent` |
| Create in bulk | `POST /rest/api/3/issue/bulk` | As above | `write:jira-work` | Up to 50 per request |
| Edit fields | `PUT /rest/api/3/issue/{issueIdOrKey}` | *Edit issues* | `write:jira-work` | Ignores status changes. No longer checks screen configuration |
| Change status | `GET`, then `POST /rest/api/3/issue/{issueIdOrKey}/transitions` | *Transition issues* | `write:jira-work` | Transitions are per workflow: read the available ones, then pick by status category (To Do, In Progress, Done), never by name |
| Assign | `PUT /rest/api/3/issue/{issueIdOrKey}/assignee` | *Assign issues* | `write:jira-work` | By `accountId`; `null` unassigns |
| Comment | `POST /rest/api/3/issue/{issueIdOrKey}/comment` | *Add comments* | `write:jira-work` | ADF body. Notifies watchers |
| Link out | `POST /rest/api/3/issue/{issueIdOrKey}/remotelink` | *Link issues* | `write:jira-work` | Creates, or updates when `globalId` already exists. Needs issue linking on in the site |
| Store data | `PUT /rest/api/3/issue/{issueIdOrKey}/properties/{propertyKey}` | *Edit issues* | `write:jira-work` | Any JSON up to 32,768 characters, not shown in Jira. JQL can search properties only for Connect and Forge apps, not OAuth 2.0 apps |
| Log work | `POST /rest/api/3/issue/{issueIdOrKey}/worklog` | *Work on issues* | `write:jira-work` | Needs time tracking on. Records time, not tokens |
| Link two issues | `POST /rest/api/3/issueLink` | *Link issues* | `write:jira-work` | |
| Add a custom field | `POST /rest/api/3/field` | *Administer Jira* (global) | `manage:jira-configuration` | |
| Search | `GET` or `POST /rest/api/3/search/jql` | *Browse projects* | `read:jira-work` | The old `/rest/api/3/search` is being removed (changelog CHANGE-2046). Results can lag recent writes; `reconcileIssues` asks for read-after-write consistency |
| Read history | `POST /rest/api/3/changelog/bulkfetch` | *Browse projects* | `read:jira-work` | Up to 1,000 issues, filtered by up to 10 fields |
| Subscribe | `POST /rest/api/3/webhook` | Connect and OAuth 2.0 apps only | `read:jira-work`, `manage:jira-webhook` | See Getting changes back from Jira |

### What Ambiently writes to Jira

1. **One remote link per linked issue (the default).** `globalId` `ambiently:work-item:<id>`, title "Ambiently", a URL to Ambiently's page for that work item (which lists its token tasks), and a summary such as "3 agent tasks · 2.4M tokens · $8.10 estimated". Because it updates by `globalId`, a refreshed total is one idempotent call. It appears in the issue's web links, written by the integration's account. A link per token task is possible too, but one per work item matches monday.com and writes less.
2. **An issue property** (`ambiently`) holding the same totals and the token task IDs, for other tools to read. Invisible in Jira. Optional, and Jira only.
3. **A custom number field** such as "Agent cost". Visible, sortable and reportable inside Jira, but a Jira admin has to create it and put it on screens.
4. **Comments and worklogs: not by default.** Comments notify watchers on every update, and a worklog records time, which token cost is not.

### Connecting a Jira site

**Credentials**

| Credential | Acts as | Fits | Limits |
| --- | --- | --- | --- |
| Personal API token, Basic auth | The person who made it | Trying the API by hand | Ties the integration to one person's account. Atlassian's security requirements say apps that collect API tokens do not comply. Not subject to the points-based rate limits |
| Service account, OAuth 2.0 client credentials | An account the Atlassian admin creates, not a person | The org connection: reading issues, writing remote links | Token from `https://auth.atlassian.com/oauth/token`, valid 60 minutes, requested again when it expires. Calls go to `https://api.atlassian.com/ex/jira/{cloudId}/…`. Needs Atlassian's centralized user management. Scopes chosen per credential |
| OAuth 2.0 (3LO) app | The person who consented | Nothing, now that people are not linked | Needs an app registered with Atlassian, and its client secret for every token |
| Forge app | The app, or the person | Panels inside Jira | Runs on Atlassian's platform, so it would have to call back into each customer's own Ambiently deployment |
| Connect app | | Nothing new | Atlassian stopped new Connect listings on Sept 17, 2025 and ends support on Jan 31, 2027 |

Recommendation: the customer's own service account, which an Atlassian admin creates in Atlassian Administration without registering any app.

**Getting changes back from Jira**

- **Admin webhook.** A Jira admin creates it once, in Jira's settings or through `/rest/webhooks/1.0/webhook`, with a JQL filter and a secret. Deliveries carry an HMAC SHA-256 signature in `X-Hub-Signature`. They do not expire.
- **Dynamic webhook.** Registered by an OAuth 2.0 or Connect app through `POST /rest/api/3/webhook`; the docs do not say whether a service account's credential qualifies. It expires after 30 days unless refreshed (`PUT /rest/api/3/webhook/refresh`), an OAuth app may register 5 per user per site, and a non-public OAuth app's webhooks are delivered only when its owner registered them. Deliveries carry a JWT signed with the app's client secret. The JQL filter takes a subset: `issueKey`, `project`, `issuetype`, `status`, `priority`, `assignee`, `reporter`, `issue.property`, `cf[id]`, with `=`, `!=`, `IN`, `NOT IN`.
- **Delivery.** Up to five retries at a random 5 to 15 minutes apart, on 408, 409, 425, 429, any 5xx, a timeout or a refused connection. `X-Atlassian-Webhook-Identifier` stays the same across retries, so it dedupes.
- **Events:** `jira:issue_created`, `jira:issue_updated`, `jira:issue_deleted`, filtered to the connected projects.
- **Polling as a backstop.** `POST /rest/api/3/search/jql` with `updated >= -15m` on the connected projects, plus a nightly repair pass.

Ambiently uses an admin webhook: a dynamic one needs an OAuth app, which Ambiently does not have for Jira.

**Rate limits.** Jira Cloud runs three limits at once (enforced from March 2, 2026 for Forge, Connect and OAuth 2.0 apps; API-token traffic stays under the burst limits only; the docs do not say which side service-account traffic falls on):

- **Points per hour.** A request costs 1 point, plus 1 per issue read and 2 per user or group read; writes cost 1. By default an app shares 65,000 points an hour across all the sites it is installed on. A per-site pool (Standard: 100,000 plus 10 per user, Premium: 130,000 plus 20 per user, Enterprise: 150,000 plus 30 per user, capped at 500,000) is granted only after Atlassian reviews the app. Pools reset at the top of each UTC hour.
- **Bursts per second, per endpoint and site.** GET and POST 100, PUT and DELETE 50.
- **Writes per issue.** 20 per 2 seconds and 100 per 30 seconds.

A 429 carries `Retry-After` and a `RateLimit-Reason` (`jira-quota-global-based`, `jira-quota-tenant-based`, `jira-burst-based`, `jira-per-issue-on-write`); Atlassian asks for backoff with jitter and for pausing everything on a quota hit.

**Jira Data Center** is out of scope for now. Atlassian ends Data Center on March 28, 2029, when it turns read-only. It speaks API v2, authenticates with personal access tokens or OAuth 2.0 service accounts with coarse READ and WRITE scopes (no admin endpoints), and still identifies users by username.

## monday.com

### Creating and editing items

monday.com's API is GraphQL at `https://api.monday.com/v2`, with the version in an `API-Version` header. Personal tokens "mirror all permission levels set in the monday.com UI": a token sees only the boards its user can see, and writes only what that user could. A service user's token presumably works the same way; that is untested. App tokens are further limited by scopes (`boards:read`, `boards:write`, `updates:write`, `webhooks:write` and others).

| Operation | GraphQL | Scope | Notes |
| --- | --- | --- | --- |
| Create | `create_item(board_id, group_id, item_name, column_values)` | `boards:write` | `column_values` is JSON keyed by column ID. Boards can now require columns (`add_required_column`, `validations`), the counterpart of Jira's required fields. `create_labels_if_missing` needs permission to change the board's structure |
| Create a subitem | `create_subitem(parent_item_id, item_name, column_values)` | `boards:write` | |
| Edit columns | `change_multiple_column_values`, `change_column_value`, `change_simple_column_value` | `boards:write` | Set a status by label or index, people as `personsAndTeams`, a link as URL and text |
| Change status | A status column's value | `boards:write` | No workflow: any label can be set. Labels carry `is_done`, the only portable meaning |
| Assign | A people column's value | `boards:write` | Which people column means "assignee" is the board's choice |
| Description | `set_item_description_content(item_id, markdown)` | `boards:write` | Replaces the item's description from Markdown |
| Comment | `create_update(item_id, body)` | `updates:write` | An "update" in monday.com. Notifies subscribers. `use_app_info` posts as the app |
| Activity entry | `create_custom_activity`, then `create_timeline_item(item_id, title, url, summary, custom_activity_id, timestamp)` | | Shows in the item's activity timeline. Can be deleted but not edited |
| Move, archive, delete | `move_item_to_group`, `archive_item`, `delete_item` | `boards:write` | |
| Add a column | `create_column` | `boards:write` | Needs permission to change the board's structure |
| Read | `items(ids)`, `boards { items_page }`, `items_page_by_column_values(board_id, columns)` | `boards:read` | Up to 100 items by ID and 500 per page |
| Search | `search { items(query, board_ids) }` | `boards:read` | Free text, at most 20 results |
| Subscribe | `create_webhook(board_id, event, url, config)` | `webhooks:write` | See Getting changes back from monday.com |

### What Ambiently writes to monday.com

1. **A link column (the default).** monday.com has nothing like Jira's remote links, so the counterpart is a link column, by default named "Ambiently", that holds Ambiently's page for the work item as its URL and "3 agent tasks · 2.4M tokens · $8.10 estimated" as its text. A column holds one link per item, which is why the shared design links per work item, not per token task. Someone with permission to change a board's structure adds the column once, when the board is connected; Ambiently can create it, or the admin can pick an existing link column.
2. **A numbers column** such as "Agent cost". Visible, sortable and summable on the board; added the same way.
3. **Timeline entries, comments: not by default.** A timeline entry cannot be edited, so a changing total would mean deleting and recreating it. An update (comment) notifies subscribers each time.

There is no hidden per-item storage like Jira's issue properties; Ambiently keeps the association itself.

### Connecting a monday.com account

**Credentials**

| Credential | Acts as | Fits | Limits |
| --- | --- | --- | --- |
| Personal API token | The person who made it | Trying the API by hand; the fallback org credential, from a dedicated member made for the integration | "Unique to each user", no expiry stated, sees what that user sees. Regenerating it invalidates the old one at once. Has all scopes |
| Service user | A non-person user (`kind` `SERVICE_USER`) | The org connection, the counterpart of Jira's service account | In the `2026-10` schema (`create_service_user`, `service_users`, `regenerate_service_user_token`, `revoke_service_user_tokens`), but not in the documentation we found. Whether it takes a seat and how it is given access to private boards is untested |

Recommendation, the same shape as Jira: the customer's own service user if it holds up in testing, otherwise a dedicated member's personal token. Webhooks stay unsigned (below), because only a monday.com app's integration token signs them, and Ambiently uses no monday.com app.

**Getting changes back from monday.com**

- **Registration.** `create_webhook` takes one board and one event, so a connected board needs a handful: `change_name`, `change_column_value` (or `change_specific_column_value` with `{"columnId": …}` for the status and people columns), `item_deleted`, `item_archived`. On creation monday.com posts a `challenge` that the endpoint must echo back. No expiry is documented.
- **Verification.** Deliveries carry a JWT, signed with the app's signing secret, only when the webhook was created with an app's integration token. A webhook created with a personal or service token is unsigned, so the receiving URL has to carry a secret of its own.
- **Delivery.** Retried "once a minute for 30 minutes".
- **Polling as a backstop.** A slow `items_page` pass over the connected boards (sorted by a last-updated column where the board has one), at an interval that fits the daily call cap.

**Rate limits**

- **Complexity.** At most 5,000,000 points per query. Personal tokens get 10,000,000 points a minute for reads and writes together (1,000,000 on trial, NGO and free accounts); app tokens get 5,000,000 a minute each for reads and writes.
- **Calls per day,** reset at midnight UTC: 1,000 on Free, Basic and Standard, 10,000 on Pro, 25,000 on Enterprise. Failed calls count; a call that hits a rate limit counts as a tenth.
- **Calls per minute:** 1,000 (5,000 on Enterprise, 2,500 on Pro). **Concurrent requests:** 40 (250, 100). **Per IP:** 5,000 per 10 seconds.
- Errors carry `retry_in_seconds`; minute limits add `Retry-After`. `RateLimit-Policy` and `RateLimit` headers report what is left.

1,000 calls a day is the tightest constraint in either tool. On a Standard account Ambiently has to run on webhooks, read items in batches of up to 100, and refresh a link no more than every several minutes per item. The same habits are applied to Jira so the two adapters behave alike.

**API versions.** A new version arrives every quarter; `2026-10` became current on Oct 1, 2026, `2026-07` is in maintenance and `2027-01` is the release candidate. A version stays stable for at least six months and deprecations are announced six months ahead. The adapter pins a version in `API-Version` and moves forward deliberately, the way the harness adapters track releases.

## Tying a repository to its Jira project or monday.com board

Ambiently's project is the repository, named by its git remote (`acme/payments-api`), which `team_repo` maps to a board. A repository can be tied to the Jira projects and monday.com boards its work is tracked in. Ties are many-to-many: a Jira project can span a backend and a frontend repository, and a monorepo can serve several Jira projects.

**What a tie does.** It narrows the association step to the work items that can plausibly be the repository's:

- Candidates by title (step 3 under How an association gets made) come only from tied containers. With no tie, that step does not run, rather than guess across every project in a site.
- A monday.com item ID links on its own only when the item is on a tied board. On another connected board it is only a suggestion, since a bare number is weak evidence.
- A Jira key links wherever its project is connected, tied or not: a key is explicit, and work does cross projects. Those links are what ties are learned from.
- The manual picker searches tied containers first, then every connected one.

**What a tie never does.** It does not decide a token task's team, board or boundaries; a task's team still follows its repository through `team_repo`. Only the association step reads ties. Removing a tie leaves existing associations as they are and only narrows future candidates.

**How ties get made.** In keeping with the rule that a project gets its board on its own, no one has to set ties up, but anyone entitled can:

1. **Learned from references.** When the links made from explicit references in a repository's work all point into one container (proposal: at least three, and none elsewhere in the last 30 days), Ambiently ties the two (source `inferred`), records it in the activity log, and lets an admin undo it. When references split across containers, each one is proposed to the repository's team admins instead.
2. **Proposed by name.** When a site or account is connected, and when a new repository gets its board, Ambiently proposes containers whose key or name matches the repository's (`payments-api` against Jira's `PAY` "Payments", or a board called "Payments API"). A team admin accepts with one click. A name match is never applied on its own.
3. **Picked in passing.** When someone links a work item by hand to a token task from a repository not tied to that item's container, the dashboard offers to tie them: applied at once for a team admin, a proposal otherwise.
4. **Set by hand.** In Settings, each repository on a team's page lists its tied containers, and a team admin of that team or an org admin ties and unties them. Org admins can tie in bulk while connecting a site.

Ties are changed through `lib/settings-mutations.ts`, scoped to who may administer the repository's team, with a case in `apps/web/test` like every settings mutation. A tie holds a whole container. Narrower scopes, such as a Jira component or label or a monday.com group, can come later if a container proves too broad.

## How an association gets made

A separate step, after the summarizer has written the token task's summary and outside `processCall`'s transaction, looks for evidence and either links or suggests. Strongest first:

1. **A reference in the token task's branches, commit messages or pull request titles and descriptions.** These are already recorded as signals. For Jira, a key whose project is connected; for monday.com, a number that turns out to be an item on a board tied to the repository (on any other connected board it is a suggestion). The tool confirms the work item exists, then the link is made automatically, with the method saying where the reference was found.
2. **A reference in a prompt.** A suggestion only: people mention other work while they work.
3. **A title candidate.** A work item in a container tied to the repository, open while the work happened (Jira: In Progress; monday.com: not done and updated in that window), whose title the summarizer finds close to the token task's. A suggestion with a confidence. With no assignee to narrow it, this leans on the tie, and without one this step does not run.
4. **A person picks the work item** from the task panel, searching the repository's tied containers first and then every connected one.

Only the first links on its own; everything else waits for a person's click. People can correct any of it (see Correcting associations).

After a link changes, or a linked token task's totals change, the work item's link is refreshed: on a debounce (at most once every few minutes per work item), never from `rollupTask`.

**What leaves Ambiently.** Anything written to either tool can be read by everyone who can see that project or board, outside Ambiently's own visibility rules (prompt visibility, private tasks) and its retention. So: write derived data only (totals and a link), never prompts or replies; leave a private token task out of the totals that are written; and show cost per person only if a team turns it on (see the spec's open question on works councils).

## Correcting associations

People sign in to Ambiently's dashboard (spec: Sign-in and onboarding) and correct any association the step made, or failed to make. Automatic links need strong evidence, but a reused branch name, a stale key in a commit message or a mistyped item ID will still link the wrong work item now and then. Until someone fixes it, that link puts cost on the wrong work item, in Ambiently and in the tool.

**Who may correct.** Whoever may edit the token task (spec: Orgs, teams and access control): members of its team and its team admins, and on a private task only its owner and the team's admins. Viewers see links but cannot change them. Nobody needs a Jira or monday.com account to correct a link: the person changes Ambiently's association, and Ambiently updates what it wrote in the tool.

**Where.**

- **The task panel** lists the token task's work items under Links (spec: Task panel). Each says how it was linked and from what, such as "Linked automatically: `PAY-142` in branch `pay-142-retry-uploads`" or "Linked by Dana". Suggestions waiting for a click sit beside them, with their reason and confidence.
- **The work item's page in Ambiently**, the one the link in Jira or monday.com points to, lists its token tasks with the same explanations.
- **A review list** for each team: automatic links from the last 7 days, newest first, for a team admin to scan.
- **The REST API**, with the same permissions: link, unlink and dismiss on the tasks endpoints (spec: APIs, MCP server and integrations).

**What a person can do.**

- **Remove a link** ("Not this work item"), with an optional reason: wrong item, not tracked work, or other.
- **Replace it** with another work item, from the same picker as step 4 of How an association gets made.
- **Add a link** the step did not make, or **accept a suggestion**.
- **Dismiss a suggestion.**

**What a correction does.**

1. **It never changes the token task.** Its title, status, team and cost stay as usage made them; only the association changes.
2. **It sticks.** The association step never again makes a link a person removed, or shows a suggestion they dismissed, for that token task and work item, whatever the evidence. A link a person made is never removed by automation. This is the same principle as a manual status move locking the field (`fieldLocks`).
3. **It can reach later work.** When the removed link came from a reference that will keep turning up, such as a branch name, Ambiently offers a wider choice: "Also stop linking work on `pay-142-retry-uploads` to PAY-142". That stores a block for the repository, branch and work item, which the step honors for every later token task.
4. **It updates the totals.** The work item's totals are recomputed from its remaining links at once. The link in the tool is refreshed on its usual debounce: its totals change, or, once no token task is left, the remote link is deleted (Jira) or the link column cleared (monday.com).
5. **It is recorded** in the token task's activity log as a `link` event, from and to, with source `user` and the actor, and on the work item's page.
6. **It feeds ties.** A removed automatic link does not count toward learning a tie. When a quarter or more of the automatic links in a repository's learned tie are removed within 30 days (proposal), the tie is proposed for undoing to the team's admins. A manual link into an untied container offers a tie, as under Picked in passing.

**Splitting and merging token tasks** (spec: Task panel) carry links along. On a split, each automatic link goes with the part that holds the turn its evidence came from, and a link a person made stays with whichever part they choose. On a merge, the merged task keeps every link, removal and dismissal of both.

**Learning from corrections.** Each correction keeps the evidence that made the link, so it can become a case in the labeled evaluation set, which already grows from user corrections (spec: Testing strategy). The share of automatic links removed within 30 days is tracked per org and tool, as the live measure of their precision. Proposal: under 2%, in line with the 98% bar under Testing strategy below.

## Receiving changes and text from the tools

Webhook deliveries and polled changes go through one path, built the way hook events are (`apps/web/src/lib/hooks.ts`, `services/worker/src/hooks.ts`):

1. **Receive.** A dashboard route, `POST /api/v1/integrations/{connection}`, checks each delivery: Jira's `X-Hub-Signature`, or the secret in monday.com's URL. It answers monday.com's `challenge`, drops a delivery ID it has already seen, and keeps only the fields Ambiently uses. It masks them, stores the event in `pms_event`, and answers at once. It never calls the tool or waits on the worker while the sender waits.
2. **Mask.** Text from a tool is treated like text from a harness. Issue and item titles, status labels and assignee names pass through the shared redaction rules (`packages/redaction/rules.json`, through the worker's `redact.ts`) and then `storable()`, which replaces NUL and lone surrogates. Descriptions, comments and pull request bodies are read for references and never stored. Titles are cut at 500 characters (proposal).
3. **Process.** The worker handles events in order of arrival, each on its own, so one that fails does not hold up the rest. An event that fails five times is dropped, and a note of it with no content is set aside on the call stream's `:dead` list, where `pnpm service status` shows it, as for hook events. Nothing is lost for good: the nightly check (Verification strategy) rereads every linked work item from the tool.
4. **Poll.** Polling writes through the same masking into the same table. The only difference the worker sees is a mark saying no webhook delivered the change, which is how missed webhooks are counted.
5. **Delete.** Handled events are deleted, and retention clears any left over. Events hold the tools' text, so they are payload class, like hook events (`retention.ts`). Titles and names on the reference copies are metadata class, and go with their connection.

**The product's own model calls.** Step 3 of How an association gets made asks the summarizer model which open work items' titles are close to a token task's. Those calls go through `model.ts` like every product call: under the system key, tagged `ambient-work:overhead` and `ambient-work:associate`, so the engine records them as overhead and never as work. Without a model, or with the org paused, step 3 is skipped; references and manual links still work.

**The kill switch** stops all of it. No tool is called, deliveries are answered and dropped, and the association step does not run. Once it is turned off, polling catches up.

## Connection lifecycle

**Connecting** is for org admins, in Settings → Integrations:

1. The admin enters the site or account and the credential: a Jira service account's client ID and secret, or a monday.com service user's or member's token.
2. Ambiently tests it at once (Jira: `GET /rest/api/3/myself` and the project list; monday.com: `me` and the board list) and says plainly what failed.
3. The admin picks the projects or boards to connect, and for each monday.com board its status, assignee and link columns.
4. Ambiently sets up the webhooks. For Jira it shows a URL and a secret it generated, to paste into a Jira admin webhook. For monday.com it creates each board's webhooks itself. Until the first delivery arrives, the connection shows "waiting for Jira's webhook" and polling covers the gap.
5. Ambiently proposes ties by name, and runs the association step over the org's token tasks from the last 30 days, so recent work gets its links (proposal). That backfill writes links into the tool like any other link, within the budget.

**Credentials** are sealed with the org's key, bound to the connection's ID. That key is the per-org key in `org.payload_key`, wrapped by the deployment's master key (`seal` in `payload-crypto.ts`). A credential is never shown again, logged, or returned by any query. Webhook secrets are generated by Ambiently and sealed the same way.

**Rotating.** An admin enters a new credential, and Ambiently tests it before it replaces the old one. A new webhook secret is accepted alongside the old one for 24 hours (proposal), then the old one stops working.

**When a credential stops working** (revoked, expired, or its permissions taken away), the first 401 or 403 puts the connection in `credential_failed`. Syncing stops, with no retry storm; `pnpm service status` turns red, and org admins see it in the dashboard. Links stay as they are. Once a working credential is entered, polling catches up from where it stopped.

**When a project or board goes away** (deleted, archived, or out of the credential's reach), it is marked unreachable. Its work items are shown as stale, with their links and ties kept until an admin removes them.

**Disconnecting** is for org admins, for a whole connection or one project or board:

- Syncing stops. Ambiently deletes the webhooks it created, and tells the admin to delete Jira's admin webhook.
- The admin chooses whether to remove what Ambiently wrote in the tool: Jira's remote links (deleted by `globalId`), and monday.com's link and numbers column values. Removing is the default.
- The credential, reference copies, ties and associations of that connection are deleted, and each removed association is recorded in its token task's activity log.
- Token tasks are untouched.

Reconnecting later starts fresh, with a new backfill. Deleting an org disconnects everything.

## Dashboard

All reads go through `lib/queries.ts` and `lib/settings-queries.ts`, and all writes through `lib/mutations.ts` and `lib/settings-mutations.ts`, scoped to what the viewer may see or administer.

| Screen | Who | What it shows and does |
| --- | --- | --- |
| Settings → Integrations (new, `settings/integrations`) | Org admins | Each connection with its state (connected, waiting for its first webhook, credential failing, paused, out of today's calls), when it last heard from the tool, and monday.com's calls left today. Connect, rotate and disconnect. While a connection is failing, a banner on every page tells org admins |
| A team's page (`settings/teams/[prefix]`) | Team admins, org admins | Each repository's ties with their source (learned, name, picked, set by hand) and proposals waiting. Tie and untie |
| Task panel, Links | Anyone who can see the task; correcting needs the right to edit it | Linked work items with how and why each was linked, suggestions, and the corrections under Correcting associations |
| Work item page (new, `work-items/[id]`), where the tool's link leads | Anyone who can see at least one of its token tasks | The reference, title and status (the tool's own label), a link into the tool, and the totals. Its token tasks, each with owner, cost and how it was linked. Its history. A private token task counts in the totals but is listed only to those who may see it |
| Team review list | Team admins | Automatic links from the last 7 days, newest first, each correctable in one click |
| Board cards | Anyone who can see the board | A chip with the linked work item's reference (`PAY-142`), opening its page |

## Operations

**Metrics,** on the worker's existing Prometheus endpoint. The `tool` label is `jira`, `monday` or `github`:

| Metric | Type | Counts |
| --- | --- | --- |
| `ambient_pms_requests_total` | Counter | Calls to a tool's API, by `tool` and `outcome` (`ok`, `rate_limited`, `auth_failed`, `error`) |
| `ambient_pms_budget_remaining` | Gauge | What the tool says is left: monday.com's calls today, Jira's points where its headers report them, GitHub's requests this hour |
| `ambient_pms_events_total` | Counter | Deliveries and polled changes, by `tool` and `outcome` (`stored`, `refused`, `duplicate`, `handled`, `set_aside`, `missed_by_webhook`) |
| `ambient_pms_oldest_event_seconds` | Gauge | Age of the oldest tool event not yet handled |
| `ambient_pms_connections` | Gauge | Connections by `tool` and `state` |
| `ambient_associations_total` | Counter | Links and suggestions by `tool`, `method` and `outcome` (`linked`, `suggested`, `accepted`, `dismissed`, `removed`) |
| `ambient_pms_link_writes_total` | Counter | Writes of Ambiently's link into a tool, by `tool` and `outcome` |
| `ambient_pms_drift_total` | Counter | Differences the nightly check found and repaired, by `tool` and `kind` (`link`, `copy`, `orphan`) |

**Alerts,** in `deploy/prometheus/alerts.yml`:

| Alert | Fires when | Severity |
| --- | --- | --- |
| `AmbientPmsCredentialFailing` | A connection has been in `credential_failed` for 10 minutes | Critical |
| `AmbientPmsWebhooksSilent` | Polling has found changes that no webhook delivered, for an hour | Warning |
| `AmbientPmsEventsWaiting` | The oldest tool event has waited more than 15 minutes | Warning |
| `AmbientPmsEventsSetAside` | Any tool event was set aside | Warning |
| `AmbientPmsBudgetLow` | Less than 20% of a tool's budget is left | Warning |
| `AmbientPmsDrift` | The nightly check repaired anything | Warning |

**`pnpm service status`** gains a row for each tool, read from the worker's metrics. It turns red when a connection's credential fails, an event is set aside, webhooks have gone silent while polling still finds changes, or the day's budget is spent. As with the other red rows, the menu bar icon turns into a warning and posts a notification. `pnpm service retry` cannot give a dropped tool event back, and says so; the nightly check rereads its work item.

## Data model sketch (proposal)

| Entity | Key fields | Notes |
| --- | --- | --- |
| `pms_connection` | org, tool (`jira`, `monday`), tenant ID (cloud ID or account ID), site URL or slug, sealed credential, sealed webhook secrets (the current one and, during a rotation, the previous one), pinned API version, state (`waiting_for_webhook`, `connected`, `credential_failed`, `paused`), last change received at, polling cursor, connected by | One per connected Jira site or monday.com account. Credentials and secrets are sealed with the org's key |
| `pms_container` | org, connection, external ID, key or name, status field, assignee field, link field, state (`ok`, `unreachable`) | A Jira project or a monday.com board. The three field IDs matter only for monday.com boards |
| `pms_event` | org, connection, delivery ID, kind, masked fields, delivered or polled, received at, attempts | A change waiting for the worker; deleted once handled. Payload class for retention, like `hook_event` |
| `project_container` | org, repository (references `team_repo`, so it follows the rename from a bare name to the full one), container, source (`inferred`, `name`, `picked`, `admin`), created by, created at | A tie. Unique per repository and container. Read only by the association step |
| `work_item` | org, connection, container, external ID, reference (`PAY-142` or the item ID), URL, title, status category (`todo`, `in_progress`, `done`, `open`), status label, assignee names, updated at, deleted at, what Ambiently last wrote there and when, last checked at | A reference copy, kept current by webhooks and checked nightly. Metadata class for retention; removed with its connection |
| `task_work_item` | org, task, work item, state (`linked`, `suggested`, `dismissed`, `removed`), method (branch, commit, PR, prompt, suggestion, manual), evidence (the reference and where it was found, or the suggestion's score), confidence, linked by, created at, removed or dismissed by and at, reason | The association. Many token tasks per work item. A removed or dismissed row stays, and is what stops the step from making it again |
| `link_block` | org, repository, branch, work item, created by, created at | Stops automatic links from a branch to a work item, for every later token task |

Cost per work item is the sum over its linked token tasks, computed from `task` rows, the same way card totals are summed from `call` rows. Ambiently also needs a page per work item for the link to point at: its token tasks, their owners, and the totals.

## Verification strategy

Verification runs in three stages: before building, while building, and in production.

### 1. Before building: check every claim the design rests on

Nothing in this document has been tried against a live Jira site or monday.com account. A capture session on the sandboxes (Testing strategy, Sandboxes and credentials) checks each claim below. Its responses become the first fixtures, and its results settle which branch of the design is built. A claim that does not hold is corrected in this document before any adapter is written.

| Claim or question | How it is checked | If it holds | If not | Blocks |
| --- | --- | --- | --- | --- |
| A Jira service account can read projects and issues and write remote links | Create one on the developer site; call `/myself`, list projects, then create, read, update and delete a remote link by `globalId` | Built as designed | A dedicated member's API token, which the connect screen flags as tied to a person | The Jira connection |
| A service account takes no Jira seat | Compare the site's user count before and after | Nothing to say | Say so on the connect screen | Nothing |
| Points-based limits apply to service-account traffic | Read `X-RateLimit-*` and `Beta-RateLimit-Policy` on its responses | The budget counts points | The budget counts bursts only | Nothing |
| A service account can register dynamic webhooks | Try `POST /rest/api/3/webhook` | Offered in place of the admin webhook | The admin webhook, as designed | Nothing |
| Admin webhooks sign with `X-Hub-Signature` and carry the fields the adapter reads | Capture `jira:issue_created`, `jira:issue_updated` (status, assignee, summary) and `jira:issue_deleted` | Built as designed | Fix the check and the fields read | The Jira webhook route |
| monday.com service users work as the org credential | Create one, give it a private board, compare the seat count | Built as designed | A dedicated member's personal token | The monday.com connection |
| `create_webhook` works with that token, and needs a known board permission | Create each event's webhook; capture the `challenge` and every event | Built as designed | Name the permission on the connect screen | monday.com webhooks |
| Link columns can be set and cleared, status labels report `is_done`, and people columns read back as names | Capture each | Built as designed | Change the column handling | monday.com links |
| The daily call cap is per account or per token | Watch `RateLimit` across two tokens | Per token: the connection's own | Per account: shared with the customer's other integrations, so the budget assumes half | Nothing |
| monday.com's GitHub integration reads item IDs from branch names | Try it where monday dev's GitHub integration is available | Nothing changes | Nothing changes: every number is looked up anyway | Nothing |
| Title candidates without assignees are precise enough | The labeled evaluation set | Keep step 3 | Drop step 3; references, ties and manual links remain | Nothing |
| A real team's link writes fit the budget | `ambient_pms_link_writes_total` with the first design partners | Nothing changes | Lengthen the debounce | Nothing |

### 2. While building: tests

The Testing strategy below. Every claim checked in stage 1 becomes a fixture the contract tests hold the adapters to, and the weekly live run checks them again.

### 3. In production: check continuously, and never quietly

- **The nightly drift check.** For every linked work item, the link Ambiently wrote is read back and compared with what it last wrote: on Jira by `GET /rest/api/3/issue/{issueIdOrKey}/remotelink?globalId=…`, on monday.com from the link column, 100 items a call. Its reference copy is compared with the tool's current title and status. Every work item Ambiently ever wrote to but no longer links is checked for a leftover link. Differences are repaired and counted (`ambient_pms_drift_total`), and any repair raises `AmbientPmsDrift`, since it means a write was lost or someone changed Ambiently's link by hand. On a monday.com Standard account the check takes a few dozen calls.
- **Webhook health.** Every change polling finds that no webhook delivered is counted (`missed_by_webhook`); an hour of them means the webhook is broken.
- **Link precision.** The share of automatic links removed within 30 days, by tool and method, against the proposed 2%; and the shares of suggestions accepted and dismissed. These are reviewed monthly, and each removed automatic link is a candidate for the labeled set.
- **Reference health.** References that name a connected project or board but no work item in it are counted; a rising count means references are being read wrongly.

Each check is a metric, and each check that finds something raises an alert or turns a status row red.

## Testing strategy

Two failures would cost the most trust: connecting a tool changing token tasks, which breaks the rule, and a wrong association quietly putting cost on the wrong work item. The tests are built around those, on the same layers as the product's (spec: Testing strategy). Nothing in the default test run calls a real Jira or monday.com.

### Fakes and fixtures

- **Recorded fixtures.** Real responses and webhook payloads, captured from the sandboxes below with every name, email and account ID replaced by made-up ones, live in `services/worker/test/fixtures/`, named by tool and API version (`monday-2026-10-…`; Jira's by capture date). As with harnesses: when a tool changes a shape, capture first, then change the adapter and its fixtures together.
- **A fake for each tool.** In process for tests, it serves those fixtures from state it keeps (projects and boards, issues and items, remote links and link columns, webhooks). It fails on demand: 401, 404, 429 with each `RateLimit-Reason` or `retry_in_seconds`, `DAILY_LIMIT_EXCEEDED`, 5xx, timeouts. It counts every call and keeps every request body, for the budget and privacy checks. The same fakes run as a dev process (`pnpm dev:pms-stub`, say), so the dashboard can be tried against them the way `router/dev-proxy.sh` runs on a stub model provider, and so the stub compose stack and `deploy/smoke.sh` can check that a link appears.

### Layers

| Layer | What it proves | Runs | Pass bar |
| --- | --- | --- | --- |
| Unit | Reading references: Jira keys against Ambiently keys, including the `PAY-1` collision, lowercase branch names, and keys with digits or underscores; monday.com item IDs among other numbers (pull request numbers, SHAs, timestamps). Normalizing status. Checking webhooks: Jira's `X-Hub-Signature`, monday.com's challenge and URL secret, dedupe on `X-Atlassian-Webhook-Identifier`. Backing off on each kind of rate limit. Debouncing link refreshes | Every commit | All pass |
| Contract | Each adapter reads every recorded response and payload correctly, and sends requests in the recorded shapes | Every commit | All pass |
| Tool-blind invariant | Every replay scenario, run once with nothing connected and once with Jira and monday.com connected, tied, and full of work items whose titles match the work, produces the same token tasks: the same boundaries, keys, titles, statuses, turns and costs, and the same same-task model calls. The one documented exception, a key in a connected Jira project's namespace no longer selecting Ambiently's task with that key, has its own scenario; elsewhere the connected site has no project sharing a board's prefix | Every commit | Identical |
| Association replay | New scripted sessions (below) end with the expected associations, suggestions and ties, and no others | Every commit | Output matches stored expectations; any diff is reviewed |
| Corrections | Removing, replacing, adding, accepting and dismissing behave as described; no correction changes a token task; a removed or dismissed pair, or a blocked branch, is never linked again; the tool's link is updated or removed; split and merge carry links as described | Every commit | All pass |
| Access | Who may connect a site (org admins), tie a repository (its team's admins and org admins), and correct a token task's links (whoever may edit the task); viewers and people outside the team cannot, and on a private task only its owner and the team's admins can; a forged or replayed webhook is refused | Every commit (`apps/web/test`) | All pass |
| Privacy | A canary string planted in every scenario's prompts and replies never appears in any request to the fakes; a private token task adds nothing to the totals written out; under the kill switch the association step does not run and neither tool is called | Every commit | Zero canary hits; zero calls under the kill switch |
| Budget | A simulated busy day for a 20-person team (200 token tasks, 50 linked work items, webhook traffic for each) stays under half of monday.com's 1,000 calls a day on Standard, and within Jira's points | Every change to an adapter | Under budget |
| Failure injection | With either tool down, rate-limited, out of daily calls, or losing webhooks, model requests still succeed, nothing is linked twice (Jira's `globalId`, monday.com's column value), and polling repairs the reference copies once the tool is back | Before each minor release | Zero failed model requests; no duplicate links |
| Ingestion | Planted secrets (from `packages/redaction/vectors.json`) in titles and assignee names are masked before storage; NUL and lone surrogates come out as U+FFFD; descriptions and bodies are never stored; a duplicate delivery is dropped; an event that fails five times is dropped with a note that has no content, and the events behind it are still handled | Every commit | All pass |
| Model calls | Title comparisons go through `model.ts` under the system key with the overhead tags, and are recorded as overhead; they do not run under the kill switch or without a model, and references still link then | Every commit | All pass |
| Lifecycle | Connecting tests the credential and lists projects and boards; backfill links the last 30 days of token tasks; a rotated webhook secret's predecessor works through its grace period and not after; a 401 stops syncing in `credential_failed`, and a new credential catches up; a lost project is marked unreachable; disconnecting removes the webhooks, the links written in the tool when chosen, the credential and the reference copies, and leaves token tasks unchanged; no query ever returns a credential | Every commit | All pass |
| Operations | Every failure the fakes can produce moves the right metric, fires the right alert (rules tested with `promtool test rules`), and turns the right `pnpm service status` row red (`deploy/tests`) | Every commit | All pass |
| Production checks | The nightly drift check finds and repairs a link edited by hand in the fake, a lost write, a leftover link and a stale title, within monday.com's daily budget | Every commit | All pass |
| Dashboard | In `apps/web/test`: each screen's queries show only what the viewer may see, with private token tasks counted in totals but not listed. In a browser, once the repo has browser tests (spec: Testing strategy, the Dashboard layer): connecting Jira and monday.com against the fakes, tying a repository, correcting a link from the task panel and from the work item page, and the review list, with light and dark screenshots and accessibility checks | Every commit | All pass |
| Labeled evaluation | Associations on real sessions from design partners, each labeled with its right work item or none | Every change to the association step, its thresholds, or the summarizer | Proposal: 98% precision on automatic links; the right item among the top three suggestions 80% of the time; learned ties right every time |
| Live sandbox | The adapters against a real Atlassian developer site and a real monday.com developer sandbox; monday.com also on its release-candidate API version, three months before it becomes current | Weekly, like the OpenCode compatibility run, and before each release | All pass; a changed shape is captured into fixtures before the adapter changes |

### Scenarios to add

New scripted sessions in `services/worker/src/replay/scenarios.ts`, against the seed's boards (Payments, prefix `PAY`, on `acme/payments-api`; Web, prefix `WEB`, on `acme/storefront`) and work items seeded into the fakes:

- **A Jira key in the branch, colliding.** Jira project `PAY` is connected and tied to payments-api, and its PAY-1 ("Fix receipt rounding") collides with the seed's planned card PAY-1 ("Add rate limiting to upload API"). Dana works on `pay-1-fix-receipt-rounding`. Expected: a new automatic token task, not the planned card; that task linked to Jira's PAY-1 by `branch`; Ambiently's PAY-1 untouched.
- **A Jira key in a prompt.** "Do it the way we did PAY-7." Expected: a suggestion only, and the same-task question still asked.
- **A monday.com item ID in a pull request.** storefront is tied to a board. `gh pr create --title "Order history pagination (<item ID>)"`. Expected: a link by `pr`. The pull request's own number and the commit SHA match nothing; an item ID from an untied board gives a suggestion only.
- **A title candidate.** No reference at all. An In Progress issue "Flaky login test" sits in the tied project, and an issue with the same title in an untied one. Expected: only the tied one is suggested; with the tie removed, nothing is.
- **A learned tie.** Three sessions in an untied repository, each with a key into the same Jira project. Expected: links all three times, and a tie with source `inferred` after the third. A fourth into another project: a link, a proposal, no second tie.
- **A deleted work item.** A linked issue is deleted in Jira. Expected: the reference copy is marked deleted, and the token task is unchanged.
- **Unattributed work.** A call with no known person but a key in its branch. Expected: the explicit link is made, even before the person is known.
- **A correction sticks.** Dana's token task on `pay-142-retry-uploads` is linked to PAY-142 automatically, and she removes the link. The session goes on with more calls on the same branch. Expected: no new link to PAY-142, the token task unchanged, and the remote link on PAY-142 deleted at the next refresh. A second run where she also blocks the branch: a new token task on that branch is not linked either, while one on another branch with the same key still is.
- **A replaced link.** A person replaces an automatic link to PAY-142 with PAY-150. Expected: a `manual` link to PAY-150, PAY-142's totals dropping to what is left, both remote links refreshed, and a `link` event in the activity log.
- **A poisoned event.** An issue title holding a NUL and a planted secret, followed by ten ordinary events. Expected: the title stored masked, with U+FFFD in place of the NUL; all ten handled; nothing set aside.
- **A revoked credential.** The fake starts answering 401. Expected: `credential_failed`, no further calls, the status row red. After a new credential: polling catches up, and links due from references made in the meantime appear.
- **Disconnecting.** Expected: remote links deleted by `globalId`, reference copies, ties and associations gone, an activity log entry on each affected token task, and every token task unchanged.

### Sandboxes and credentials

- **Atlassian:** a free cloud developer site (`go.atlassian.com/cloud-dev`; community posts give 5 Jira users, not confirmed on a current Atlassian page), with a service account and an admin webhook.
- **monday.com:** a free developer sandbox account (10 seats, 1,000 items, kept apart from work data, per monday.com's docs), with a service user if they hold up, and a board for each scenario repository.
- Credentials reach the live tests as `TEST_JIRA_*` and `TEST_MONDAY_*`, and those tests run only when the variables are set, like the bucket test with `TEST_S3_ENDPOINT`.
- Webhooks need a public URL to arrive at, so their payloads are captured by hand whenever fixtures are refreshed; the weekly run covers the API calls.

## Open decisions

The questions a real site can answer are in the table under Verification strategy, stage 1. These are left for a person to decide:

- [ ] Should cost per person ever be written into either tool?
- [ ] Are three agreeing references in 30 days the right point to learn a tie, and is a whole Jira project or board narrow enough in practice?
- [ ] Should a token task's owner be told when their work is linked automatically, or are the task panel and the team's review list enough?
- [ ] Is Jira Data Center wanted before its end of life?

The proposals marked as such (the 500-character titles, the 30-day backfill, the 24-hour secret overlap, the alert thresholds, the 2% removal bar) are starting points to confirm once real traffic is seen.

## Sources

- Jira Cloud REST API v3: [reference](https://developer.atlassian.com/cloud/jira/platform/rest/v3/intro/) and its [OpenAPI description](https://developer.atlassian.com/cloud/jira/platform/swagger-v3.v3.json) (users, issues, transitions, remote links, properties, worklogs, search, webhooks, changelogs)
- Atlassian on users and email: [Profile visibility overview](https://developer.atlassian.com/cloud/jira/platform/profile-visibility/), [Guidelines for requesting access to email address](https://community.developer.atlassian.com/t/guidelines-for-requesting-access-to-email-address/27603), [Organizations REST API: users](https://developer.atlassian.com/cloud/admin/organization/rest/api-group-users/), [User privacy guide for app developers](https://developer.atlassian.com/cloud/jira/platform/user-privacy-developer-guide/)
- Atlassian authentication: [OAuth 2.0 (3LO) apps](https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/), [Create OAuth 2.0 credential for service accounts](https://support.atlassian.com/user-management/docs/create-oauth-2-0-credential-for-service-accounts/), [AX-1723: service accounts and user limits](https://jira.atlassian.com/browse/AX-1723), [Getting ready for Connect end of support](https://www.atlassian.com/blog/developer/getting-ready-for-connect-end-of-support), [Service accounts in Data Center](https://confluence.atlassian.com/enterprise/how-service-accounts-work-in-data-center-1627556033.html)
- Jira webhooks and limits: [Jira Cloud webhooks](https://developer.atlassian.com/cloud/jira/platform/webhooks/), [Rate limiting](https://developer.atlassian.com/cloud/jira/platform/rate-limiting), [Evolving API rate limits](https://www.atlassian.com/blog/platform/evolving-api-rate-limits), [Jira Data Center end of life](https://www.atlassian.com/software/jira/update)
- monday.com API: [GraphQL schema](https://api.monday.com/v2/get_schema?format=sdl&version=2026-10) (users, items, column values, updates, timeline items, webhooks, service users, search), [Users](https://developer.monday.com/api-reference/reference/users), [Authentication](https://developer.monday.com/api-reference/docs/authentication), [Webhooks](https://developer.monday.com/api-reference/reference/webhooks), [Rate limits](https://developer.monday.com/api-reference/docs/rate-limits), [API versioning](https://developer.monday.com/api-reference/docs/api-versioning)
- Sandboxes: [monday.com developer sandbox account](https://developer.monday.com/api-reference/docs/developer-sandbox), [Free Atlassian developer instances (community)](https://community.atlassian.com/forums/Jira-questions/Free-development-instance-for-JIRA/qaq-p/893137)
- monday.com and GitHub: [The GitHub integration](https://support.monday.com/hc/en-us/articles/4413247738770/), [Connecting items to pull requests](https://support.monday.com/hc/en-us/articles/21561098689298-GitHub-integration-connecting-items-to-pull-requests)
