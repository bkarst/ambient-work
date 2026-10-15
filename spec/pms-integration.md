# Project management integration: Jira and monday.com

Oct 15, 2026 · pull mode built for both tools; people connect through Ambiently's OAuth apps (decided Oct 15)

Ambiently will link its tasks to the work items teams already track in Jira and monday.com. This document sets out the rule that keeps the two kinds of task apart and the one integration shape both tools fit into. For each tool it then answers the same questions: what can be created and edited, what Ambiently would write there, and how to connect. Each connected Jira project or monday.com board runs in one of two modes. Pull mode is the default: Ambiently links its tasks to the work items people already track and writes back only a link. In push mode it also creates and updates work items for its tasks (decided Oct 14, 2026; see Modes: pull and push). People are not linked to their Jira or monday.com accounts. Ambiently already knows whose every token task is, so neither tool is asked who spent what, and both connect on the customer's own credentials with nothing hosted by Ambiently (decided Oct 14, 2026; see People are not linked). Each repository can be tied to the Jira projects or monday.com boards its work is tracked in, which narrows what its tasks can be linked to. People signed in to Ambiently's dashboard can correct any link the automatic step made, and their corrections stick. The document ends with how it is run and operated, the accounts needed to develop it (for GitHub's integration too), how it is verified and tested, and the decisions still open.

Sources: Atlassian's documentation and its OpenAPI description of the Jira Cloud REST API (`swagger-v3.v3.json`), and monday.com's documentation and its published GraphQL schema for API version `2026-10` (`https://api.monday.com/v2/get_schema`), all read Oct 14, 2026. No call has been made against a live Jira site or monday.com account yet.

## The rule: two tasks, joined after the fact

- A **token task** is the task Ambiently makes from usage (spec: Task detection and summarization). Its title, description, status, team and cost come from the agent's traffic and nothing else.
- A **work item** is a Jira issue (Jira's interface now says "work item"; the API still says issue) or a monday.com item. It belongs to the project management tool. Ambiently keeps only a reference to it.
- An **association** joins the two. It is created only after the token task has been processed, it never changes what the token task is, and either side exists without it. One work item can have many token tasks. A token task normally has at most one work item, but nothing should forbid more.

What follows from that:

1. A work item never opens, names, splits or merges a token task. Segmentation (`assignTask` in `segmentation.ts`, `same-task.ts`) works exactly as it would with no project management tool connected.
2. A work item's status never moves a token task's status, which still moves only on evidence (spec: Status model and inference). Ambiently changes a work item's status only on an item it created in push mode.
3. A linked work item absorbs nothing. This differs from the spec's own Planned cards, into which an automatic task merges (spec: Task planning and linking, After linking). Neither tool is a source of planned tasks.
4. Push mode runs one way only. A token task can open and update a work item, and nothing done to that work item comes back.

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

Creating a work item from a token task ("Create in Jira", "Create in monday.com") is a seventh operation: by hand from the task panel in either mode, and automatically in push mode (see Modes: pull and push). It fits the rule because the token task already exists and nothing comes back.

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
| Org credential | Ambiently's OAuth 2.0 (3LO) app, authorized by a Jira admin (decided Oct 15, 2026) | Ambiently's OAuth 2.1 app, authorized by an account admin (decided Oct 15, 2026) |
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

Ambiently already knows the person behind every token task, from the provider account, key or hook token each call carries (spec: Task ownership and attribution). Token spend per person is tracked without Jira or monday.com, so neither tool's accounts are linked to Ambiently's people. Linking would only have fed one suggestion, that the token task's owner is a work item's assignee. It would have cost a sign-in for every person and Atlassian's weekly reporting of every stored account ID. Ambiently's OAuth apps (decided Oct 15, 2026) sign in one admin per connection, for the connection; they do not change this. Assignees are kept only as names on the reference copy.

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
5. **Issues, in push mode only.** Created for token tasks that have no work item, and kept current. See Modes: pull and push.

### Connecting a Jira site

**Credentials**

| Credential | Acts as | Fits | Limits |
| --- | --- | --- | --- |
| Personal API token, Basic auth | The person who made it | Trying the API by hand | Ties the integration to one person's account. Atlassian's security requirements say apps that collect API tokens do not comply. Not subject to the points-based rate limits |
| Service account, OAuth 2.0 client credentials | An account the Atlassian admin creates, not a person | The test harness and captures, which have no one to click through a consent screen | Token from `https://auth.atlassian.com/oauth/token`, valid 60 minutes, requested again when it expires. Calls go to `https://api.atlassian.com/ex/jira/{cloudId}/…`. Needs Atlassian's centralized user management. Scopes chosen per credential. Cannot register dynamic webhooks (stage 1) |
| OAuth 2.0 (3LO) app | The person who consented | The org connection: an admin clicks "Connect Jira" and consents | Needs an app registered with Atlassian, and its client secret for every token and refresh |
| Forge app | The app, or the person | Panels inside Jira | Runs on Atlassian's platform, so it would have to call back into each customer's own Ambiently deployment |
| Connect app | | Nothing new | Atlassian stopped new Connect listings on Sept 17, 2025 and ends support on Jan 31, 2027 |

**Decided Oct 15, 2026: people connect through Ambiently's own OAuth 2.0 (3LO) app.** An org admin clicks "Connect Jira" in Settings → Integrations, consents on Atlassian's page, and picks the site there. Nothing is pasted. As built:

- **Authorization.** `https://auth.atlassian.com/authorize` with `audience=api.atlassian.com`, `prompt=consent`, a `state` tied to the admin's browser (an HttpOnly cookie, ten minutes), and the scopes `read:jira-work write:jira-work read:jira-user manage:jira-webhook manage:jira-configuration offline_access`. `manage:jira-configuration` (added Oct 15, 2026) is for creating a Jira project for a new repository, which also needs the person authorizing to hold Jira's Administer Jira permission. The callback is `{dashboard}/api/v1/integrations/oauth/jira/callback`, registered on the app. The code is exchanged with the app's client secret.
- **Site.** The admin picks the site on Atlassian's page, and nothing is typed in Ambiently. `accessible-resources` lists the sites the authorization reaches: with one, it is connected; with several, the connection waits in `choosing_site`, syncing nothing, until the admin picks one from the list the page shows. One connection holds one site.
- **Tokens.** The access token lasts an hour; the refresh token rotates on every use, and the one spent stops working (`403 invalid_grant`). It expires after 90 days unused; Atlassian allows a 10-minute reuse leeway. A connection's tokens are sealed as its credential and refreshed only under a lock on its row, by whichever process (worker or dashboard) needs a token, so two never spend the same refresh token (`integrations/oauth.ts`). A refused refresh puts the connection in `credential_failed`, and the admin clicks "Reconnect", which must reach the same site.
- **Who it acts as.** The admin who consented: remote links appear as written by them, and if they lose access the connection fails until someone reconnects. People are still not linked (People are not linked): the authorization identifies the connection, not the people whose tasks are linked. A delivery's actor no longer tells Ambiently's writes from that admin's own edits (a service account's carried `accountType: "app"`, stage 1), so push mode's locks compare each changed field with what Ambiently last wrote instead (phase 9).
- **Where the client secret lives.** In the deployment's `.env` (`AMBIENT_JIRA_CLIENT_ID`, `AMBIENT_JIRA_CLIENT_SECRET`), read by the dashboard for the exchange and by the worker for refreshes. A deployment a customer runs themselves cannot hold Ambiently's secret; there the exchange and refresh move to the hosted relay (`spec/github-integration.md`), an open decision below.
- **The app is private until shared.** Only its owner can authorize a private app; customers need it shared ("Enable sharing" under Distribution), and they see Atlassian's warning that it has not been reviewed.
- **Rate limits.** OAuth 2.0 apps fall under the points-based limits enforced from March 2, 2026.

The service account path stays in the adapter for the live tests and captures only; the dashboard offers no way to paste a credential.

**Getting changes back from Jira**

- **Admin webhook.** A Jira admin creates it once, in Jira's settings or through `/rest/webhooks/1.0/webhook`, with a JQL filter and a secret. Deliveries carry an HMAC SHA-256 signature in `X-Hub-Signature`. They do not expire.
- **Dynamic webhook.** Registered by an OAuth 2.0 or Connect app through `POST /rest/api/3/webhook`; the docs do not say whether a service account's credential qualifies. It expires after 30 days unless refreshed (`PUT /rest/api/3/webhook/refresh`), an OAuth app may register 5 per user per site, and a non-public OAuth app's webhooks are delivered only when its owner registered them. Deliveries carry a JWT signed with the app's client secret. The JQL filter takes a subset: `issueKey`, `project`, `issuetype`, `status`, `priority`, `assignee`, `reporter`, `issue.property`, `cf[id]`, with `=`, `!=`, `IN`, `NOT IN`.
- **Delivery.** Up to five retries at a random 5 to 15 minutes apart, on 408, 409, 425, 429, any 5xx, a timeout or a refused connection. `X-Atlassian-Webhook-Identifier` stays the same across retries, so it dedupes.
- **Events:** `jira:issue_created`, `jira:issue_updated`, `jira:issue_deleted`, filtered to the connected projects.
- **Polling as a backstop.** `POST /rest/api/3/search/jql` with `updated >= -15m` on the connected projects, plus a nightly repair pass.

Ambiently registers a dynamic webhook as its app when the admin picks projects: one per site, `jira:issue_created`, `jira:issue_updated` and `jira:issue_deleted`, filtered by `project in (…)` over the connected projects, re-registered when a project is added, deleted on disconnect, and refreshed daily (`refreshToolWebhooks`). Its deliveries carry a JWT in `Authorization`, verified as HS256 with the app's client secret, with any `exp` honored. Jira's documentation names neither the algorithm nor the claims, and says the registered URL "must use the same base URL as the app" without defining an OAuth app's base URL; both are checked on the first real connection (Verification strategy). Where Jira refuses the webhook, the connection page offers the URL and a secret for an admin webhook instead, and polling covers the gap either way.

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
4. **Items, in push mode only.** Created for token tasks that have no work item, and kept current. See Modes: pull and push.

There is no hidden per-item storage like Jira's issue properties; Ambiently keeps the association itself.

### Connecting a monday.com account

**Credentials**

| Credential | Acts as | Fits | Limits |
| --- | --- | --- | --- |
| Personal API token | The person who made it | Trying the API by hand; the live tests and captures | "Unique to each user", no expiry stated, sees what that user sees. Regenerating it invalidates the old one at once. Has all scopes |
| Service user | A non-person user (`kind` `SERVICE_USER`) | Nothing yet | In the `2026-10` schema (`create_service_user`, `service_users`, `regenerate_service_user_token`, `revoke_service_user_tokens`), but not in the documentation we found. Its token cannot be given scopes (stage 1) |
| OAuth app | The person who authorized it | The org connection: an admin clicks "Connect monday.com" and authorizes | Needs an app registered in monday.com's Developer Center, its client secret for every token and refresh, and PKCE |

**Decided Oct 15, 2026: people connect through Ambiently's own monday.com app, on OAuth 2.1.** monday.com replaced its legacy flow, whose tokens never expired, with OAuth 2.1 (legacy tokens stopped working on Oct 1, 2026, by monday.com's developer forum). As built:

- **Authorization.** `https://auth.monday.com/oauth2/authorize` with a `state` tied to the admin's browser, a PKCE challenge (`code_challenge_method=S256`, required), and `force_install_if_needed=true`, so an account without the app is sent to install it first. No `scope` is sent: monday.com grants the scopes configured on the app (`me:read`, `account:read`, `boards:read`, `boards:write`, `webhooks:write`). The callback is `{dashboard}/api/v1/integrations/oauth/monday/callback`.
- **Tokens.** `POST https://auth.monday.com/oauth_ms/oauth/token` (JSON) exchanges the code with the client secret and the PKCE verifier. The access token is a JWT whose `exp` says when it runs out; each refresh returns a new refresh token. They are kept and refreshed exactly as Jira's, under the connection's row lock. The client secret is in `.env` (`AMBIENT_MONDAY_CLIENT_ID`, `AMBIENT_MONDAY_CLIENT_SECRET`), with the same open decision for deployments customers run.
- **Who it acts as.** The admin who authorized; webhook deliveries name that person as the actor for Ambiently's own writes, which push mode's locks have to account for (stage 1).

The personal token path stays in the adapter for the live tests and captures only.

**Getting changes back from monday.com**

- **Registration.** `create_webhook` takes one board and one event, so a connected board needs a handful: `change_name`, `change_column_value` (or `change_specific_column_value` with `{"columnId": …}` for the status and people columns), `item_deleted`, `item_archived`. On creation monday.com posts a `challenge` that the endpoint must echo back. No expiry is documented.
- **Verification.** Deliveries carry a JWT, signed with the app's signing secret, when the webhook was created with an app's token. Ambiently also puts a secret of its own in the receiving URL and checks that, which holds whichever token made the webhook.
- **Delivery.** Retried "once a minute for 30 minutes".
- **Polling as a backstop.** A slow `items_page` pass over the connected boards (sorted by a last-updated column where the board has one), at an interval that fits the daily call cap.

**Rate limits**

- **Complexity.** At most 5,000,000 points per query. Personal tokens get 10,000,000 points a minute for reads and writes together (1,000,000 on trial, NGO and free accounts); app tokens get 5,000,000 a minute each for reads and writes.
- **Calls per day,** reset at midnight UTC: 1,000 on Free, Basic and Standard, 10,000 on Pro, 25,000 on Enterprise. Failed calls count; a call that hits a rate limit counts as a tenth.
- **Calls per minute:** 1,000 (5,000 on Enterprise, 2,500 on Pro). **Concurrent requests:** 40 (250, 100). **Per IP:** 5,000 per 10 seconds.
- Errors carry `retry_in_seconds`; minute limits add `Retry-After`. `RateLimit-Policy` and `RateLimit` headers report what is left.

1,000 calls a day is the tightest constraint in either tool. On a Standard account Ambiently has to run on webhooks, read items in batches of up to 100, and refresh a link no more than every several minutes per item. The same habits are applied to Jira so the two adapters behave alike.

How the adapter spends them, as built (Oct 15, 2026). It counts its own calls, since no header reports the daily figure, against the cap of the account's tier. Polling reads every connected board in one call and is spaced so a day of polls uses a tenth of the cap: about every 15 minutes on a 1,000-call account, every minute and a half on Pro. A refresh of one item's link waits an hour since its last write on a 1,000-call account, proportionally less on larger tiers, never less than the debounce; a first write and a clear are not held back (proposal). A board's open items, listed for title candidates, are reused for as long as the poll spacing. The association step asks the tool only about references it has not already decided for the task; a work item whose reference copy webhooks or polling refreshed within the last day counts as confirmed (proposal), and a reference the tool said is no item is not asked about again for an hour. Title candidates are weighed once per summary. On the busy day of the budget check (Testing strategy) that comes to about 410 calls: 96 polls, about 35 confirmations, about 37 listings of open items, about 240 link writes and one read of the tier.

**API versions.** A new version arrives every quarter; `2026-10` became current on Oct 1, 2026, `2026-07` is in maintenance and `2027-01` is the release candidate. A version stays stable for at least six months and deprecations are announced six months ahead. The adapter pins a version in `API-Version` and moves forward deliberately, the way the harness adapters track releases.

## Tying a repository to its Jira project or monday.com board

Ambiently's project is the repository, named by its git remote (`acme/payments-api`), which `team_repo` maps to a board. A repository can be tied to the Jira projects and monday.com boards its work is tracked in. Ties are many-to-many: a Jira project can span a backend and a frontend repository, and a monorepo can serve several Jira projects.

**What a tie does.** It narrows the association step to the work items that can plausibly be the repository's:

- Candidates by title (step 3 under How an association gets made) come only from tied containers. With no tie, that step does not run, rather than guess across every project in a site.
- A monday.com item ID links on its own only when the item is on a tied board. On another connected board it is only a suggestion, since a bare number is weak evidence.
- A Jira key links wherever its project is connected, tied or not: a key is explicit, and work does cross projects. Those links are what ties are learned from.
- The manual picker searches tied containers first, then every connected one.

**What a tie never does.** It does not decide a token task's team, board or boundaries; a task's team still follows its repository through `team_repo`. Only the association step and push mode, which creates work items in a repository's tied container, read ties. Removing a tie leaves existing associations as they are and only narrows future candidates.

**How ties get made.** In keeping with the rule that a project gets its board on its own, no one has to set ties up, but anyone entitled can:

1. **Learned from references.** When the links made from explicit references in a repository's work all point into one container (proposal: at least three, and none elsewhere in the last 30 days), Ambiently ties the two (source `inferred`), records it in the activity log, and lets an admin undo it. When references split across containers, each one is proposed to the repository's team admins instead.
2. **Proposed by name.** When a site or account is connected, and when a new repository gets its board, Ambiently proposes containers whose key or name matches the repository's (`payments-api` against Jira's `PAY` "Payments", or a board called "Payments API"). A team admin accepts with one click. A name match is never applied on its own.
3. **Picked in passing.** When someone links a work item by hand to a token task from a repository not tied to that item's container, the dashboard offers to tie them: applied at once for a team admin, a proposal otherwise.
4. **Set by hand.** In Settings, each repository on a team's page lists its tied containers, and a team admin of that team or an org admin ties and unties them. Org admins can tie in bulk while connecting a site.
5. **Created with it.** With the setting under Projects and boards for each repository on, Ambiently makes a project or board for a repository and ties the two (source `created`).

Ties are changed through `lib/settings-mutations.ts`, scoped to who may administer the repository's team, with a case in `apps/web/test` like every settings mutation. A tie holds a whole container. Narrower scopes, such as a Jira component or label or a monday.com group, can come later if a container proves too broad.

## Projects and boards for each repository

Decided Oct 15, 2026. Ambiently gives every repository a board of its own with no one setting it up. With this setting on, a Jira or monday.com connection does the same in the tool: each repository gets a team-managed Kanban project on Jira, or a board on monday.com, that Ambiently makes, in push mode, tied to the repository as its push target. A team that turns it on finds its agents' work in its tool without configuring a project. Built in `services/worker/src/integrations/created.ts` and each adapter's `ensureContainerFor`.

**The setting.** Per connection, in Settings → Integrations ("A project for each repository", "A board for each repository"), for org admins. Turning it on asks the admin to confirm that new projects start in push mode, which writes task titles and descriptions (summaries, never prompts) where everyone who can see the project can read them. It first asks the tool whether this connection can create them, and refuses with the tool's reason if not. It covers each repository mapped to a board (`team_repo`) after it was turned on. Repositories mapped before are left alone until an admin presses "Also create one for the N repositories that have none", which extends it to all of them. Turning it off stops new ones; what was made stays.

**Which repositories.** Every repository qualifies, except one already tied to a container of the connection (in any state, whatever made the tie) and one Ambiently made a container for before. An admin who untied or removed a created project decided, and it is not made again. The worker sweeps every minute, at most three repositories per connection each time, so a backfill over many repositories does not spend the tool's budget at once. Under the org's kill switch it does nothing. Each repository is handled under an advisory lock, so two workers never make two.

**Found before made.** What Ambiently makes carries `Ambiently: <owner>/<repo>` in its description. Before creating, the adapter looks for a project or board that carries it, and ties that one instead (`integration.container.found` in the activity log, where a new one is `integration.container.created`). Reconnecting, or a lost row, never makes a second project for a repository.

**On Jira.**

- `POST /rest/api/3/project` with `projectTypeKey: software` and the template `com.pyxis.greenhopper.jira:gh-simplified-agility-kanban`, which makes a team-managed (`style: next-gen`) Kanban project with a Task issue type. Its lead is the person who authorized the connection (`/myself`).
- The name is the repository's own name (`payments-api`), or `payments-api (Ambiently)` when the site already has a project by that name.
- The key is letters only, 2 to 10 long (`keys.ts`): the initials of the name's words (`CA` for `checkout-api`), then its first three to five letters, then variations on them. It is never a key the site has, a board prefix in Ambiently, or the key of a connected Jira project, since one key naming two tasks is the collision under Disconnecting, and the key collision. When Jira refuses a key someone took meanwhile, the next is tried. The other direction holds too: a new repository's board prefix (`freePrefix` in `segmentation.ts`) never takes a connected Jira project's key.
- Creating a project needs Jira's *Administer Jira* global permission for the person who authorized the connection, and the app's `manage:jira-configuration` scope. Both are checked when the setting is turned on: `/mypermissions?permissions=ADMINISTER`, and the scopes `accessible-resources` reports for the site. A connection authorized before that scope was requested has to be reconnected.
- Push settings are the project's Task issue type. A project that requires a field Ambiently cannot fill is tied in pull mode instead.

**On monday.com.**

- `create_board(board_kind: public)` with the marker in its description. A new board has only a Name column and one group ("topics"), so Ambiently adds a Status column (the default labels Working on it, Done and Stuck, with done read from `done_colors`), a link column named "Ambiently", and a long-text "Description" column for push mode's descriptions.
- Push settings are the board's first group, the labels mapped to Ambiently's statuses (In progress and Tested to Working on it; Deployed and Completed to Done), and the Description column.
- Boards are public, so everyone in the account can see them. The app's `boards:write` scope covers creating them; no further check is made.

**Then.** The container is recorded with `created_for_repo`, in push mode from the moment it was made, so only work from then on is pushed. It is tied with source `created`, as the repository's push target unless the repository already pushes elsewhere. The connection's webhooks are then registered to cover it: Jira's one webhook is made again for all of the connection's projects, and monday.com's new board gets its own. A refusal from the tool (a permission, a scope) holds the repository back for an hour, and any other failure for ten minutes.

**Verified** (Oct 15, 2026): both real adapters made a project (`APM`, team-managed, Task issue type) and a board (Status, link and Description columns, group "topics") for a made-up repository, and found each again on a second call rather than making another. Both were removed afterwards. The sweep has run only against the fakes (`services/worker/test/created.test.ts`).

## How an association gets made

A separate step, after the summarizer has written the token task's summary and outside `processCall`'s transaction, looks for evidence and either links or suggests. Strongest first:

1. **A reference in the token task's branches, commit messages or pull request titles and descriptions.** These are already recorded as signals. For Jira, a key whose project is connected; for monday.com, a number that turns out to be an item on a board tied to the repository (on any other connected board it is a suggestion). The tool confirms the work item exists, then the link is made automatically, with the method saying where the reference was found.
2. **A reference in a prompt.** A suggestion only: people mention other work while they work.
3. **A title candidate.** A work item in a container tied to the repository, open while the work happened (Jira: In Progress; monday.com: not done and updated in that window), whose title the summarizer finds close to the token task's. A suggestion with a confidence. With no assignee to narrow it, this leans on the tie, and without one this step does not run.
4. **A person picks the work item** from the task panel, searching the repository's tied containers first and then every connected one.

Only the first links on its own; everything else waits for a person's click. People can correct any of it (see Correcting associations). In push mode, a token task this step leaves with no link may then be given a new work item (see Modes: pull and push).

After a link changes, or a linked token task's totals change, the work item's link is refreshed: on a debounce (at most once every few minutes per work item, and on a 1,000-call monday.com account at most hourly, see Rate limits), never from `rollupTask`. The engine schedules it beside `rollupTask` for every work item the task is linked to.

**What leaves Ambiently.** Anything written to either tool can be read by everyone who can see that project or board, outside Ambiently's own visibility rules (prompt visibility, private tasks) and its retention. So: write derived data only (totals and a link), never prompts or replies; leave a private token task out of the totals that are written; and show cost per person only if a team turns it on (see the spec's open question on works councils). Push mode writes more than this; see What leaves Ambiently in push mode.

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

## Modes: pull and push

Each connected Jira project or monday.com board is in one of two modes (decided Oct 14, 2026):

- **Pull mode**, the default, is everything above. Ambiently mirrors the work items people create, links token tasks to them, and writes back only its link with the totals.
- **Push mode** does all of that. It also creates a work item for a token task that has none, then keeps that item's title, description and status current as the token task changes.

Push mode keeps the rule because it runs one way. A token task can open and update a work item, and nothing a person does to that work item comes back into the token task. Segmentation, status and cost work exactly as in pull mode, and the tool-blind invariant (Testing strategy) holds in both.

### Choosing the mode

- **Per container, not per org.** One team can have issues created in its Jira project while another only gets links. Org admins set the mode in Settings → Integrations, like everything else about a connection.
- **A repository pushes into its push target:** the tied container in push mode. A repository tied to more than one push-mode container has one marked as its target; with none, its token tasks are only linked. Push mode therefore needs a tie, as title candidates do.
- **Switching to push asks for what creating needs.** For Jira: the issue type, and a default for each field the project requires on create (read from `createmeta`). For monday.com: the group new items go into, and which of the board's status labels stands for each of Ambiently's statuses. Ambiently suggests all of them. If Jira requires a field Ambiently cannot fill, the switch is refused and says which.
- **The switch applies to token tasks active after it.** Earlier token tasks are not pushed (proposal), so turning push on never floods a board with a month of work.
- **Switching back to pull** stops creating and updating. Items already created stay, linked like any other work item.

### When a work item is created

Push runs after the association step, outside `processCall`'s transaction. A token task gets a work item when all of these hold:

1. Its repository has a push target.
2. It has its person, and so its board. It is not private, and it is not a Question.
3. The association step linked it to nothing. A token task whose branch names PAY-142 is linked to PAY-142, never given a second issue.
4. No suggestion is waiting for it. A waiting suggestion holds creation for 24 hours (proposal), so a person who accepts it is not left with a duplicate. Once it is dismissed or the hold runs out, creation goes ahead.
5. It has settled: it has reached Tested or later, or has had no call for 30 minutes (proposal). Token tasks are small, and their titles change in the first minutes. An item created at the first call would be renamed several times, and might belong to a task that segmentation later merges away.

A token task is given at most one item automatically, ever. If that item is deleted in the tool, or a person removes its link in Ambiently, Ambiently does not create another. A person can still create one by hand from the task panel.

### What push mode writes

| Field | Jira | monday.com | From |
| --- | --- | --- | --- |
| Title | `summary` | Item name | The token task's title |
| Description | `description`, in ADF | `set_item_description_content`, in Markdown | The token task's description, with a link to its page in Ambiently |
| Status | A transition into the matching status category: In progress and Tested → In Progress, Completed and Deployed → Done. A team may name a Jira status for each of Ambiently's instead | The label mapped to the token task's status when the board was switched | The token task's status |
| Link and totals | Remote link | Link column | As in pull mode |
| Marker | Label `ambiently`, at creation | The group chosen for new items | So people can find what Ambiently made |

- **Assignee: none.** People are not linked (see People are not linked), so items are created unassigned, with the integration's account as reporter. See Open decisions.
- **More than one token task.** Other token tasks can link to a created item later, for example from a branch named after it. Its status is then In Progress while any linked token task is In progress or Tested, and Done once all are Completed or Deployed. Private token tasks do not count. A follow-up to a deployed token task that links to the same item moves the item back to In Progress.
- **Only items Ambiently created are updated.** A work item people made gets only the link and totals, even when its container is in push mode (see Open decisions).
- **Writes go out on the link's debounce,** with all of an item's changed fields together: on Jira one edit and at most one transition, on monday.com one `change_multiple_column_values` plus the description. A transition the workflow refuses (a validator, or a required field on its screen) is counted and not retried until the token task's status changes again.

### When a person edits a pushed item

Each field Ambiently writes on an item it created is Ambiently's until a person changes it in the tool. A change to that field by anyone but the integration's account, whether a webhook delivers it or polling finds it, locks the field. From then on Ambiently never writes that field on that item again. A person who renames the issue keeps their name. A person who moves it to Done keeps it there, while Ambiently goes on updating the description and totals. This is `fieldLocks` seen from the tool's side. The work item's page shows each lock, and whoever may edit one of the item's token tasks can clear it.

Ambiently's own locks still apply on its side: a title a person edited in Ambiently is the title that gets pushed.

### Splits, merges and private tasks

- **Split.** The item stays with the part that holds the turn it was created from. The other part is a new token task and goes through the steps above on its own.
- **Merge.** The merged token task keeps both items' links, as under Correcting associations. Ambiently keeps updating the older item. On Jira it links the newer one to the older as a duplicate (`POST /rest/api/3/issueLink`) and stops writing its fields; on monday.com it only stops writing them. Closing the newer item is left to people.
- **Marked private after it was pushed.** Every write to its item stops, and its share drops out of the totals. What was already written stays in the tool. The task panel says so, and offers to delete the item when the credential may (Jira's *Delete issues* permission; monday.com's `delete_item`).

### What leaves Ambiently in push mode

Pull mode writes only totals and a link. Push mode also writes the token task's title and description. These are summaries, never prompts, replies or transcripts, and they have already passed the redaction rules applied to the summarizer's output. But they are drawn from what people asked their agents. In the tool, everyone who can see the project or board reads them, whatever the team's prompt visibility level. They also stay there after Ambiently's retention would have removed them, since retention and deletion in Ambiently do not reach the tool. The switch to push mode tells the admin this before it takes effect.

### As built (Oct 15, 2026)

Push mode is built for Jira and monday.com (`services/worker/src/integrations/push.ts`, `push-locks.ts`), with these decisions taken where the design above left room:

- **It waits for a summary.** Without a summary a token task's title is its first prompt, and push writes summaries, never prompts. So a task is pushed only once the summarizer has written its title, or a person has; a deployment without a summarizer model creates nothing.
- **The defaults the open decisions proposed:** created when Tested or quiet for 30 minutes, unassigned, statuses only on items Ambiently created, planned cards never pushed.
- **One status per item.** The item shows In progress while any linked token task is In progress or Tested, and Completed once all are Completed or Deployed. Jira moves by status category through the first transition its workflow offers; naming a Jira status for each of Ambiently's is not built. monday.com uses the label map chosen at the switch.
- **monday.com descriptions** go into a long-text column picked at the switch (none if the board has none), since `set_item_description_content` fails (stage 1). A create is one `create_item`; an update, link included, is one `change_multiple_column_values`.
- **Locks compare values.** The integration acts as the admin who authorized it, so a field locks when the tool shows a value that is neither what Ambiently last wrote nor what it would write now (Jira's status by category). Descriptions are never locked, since neither tool's events carry them.
- **A refused create** (a required field, a permission) is counted (`ambient_pms_item_writes_total`, outcome `refused`) and that task is not tried again for an hour. A refused transition is remembered and not tried again until the item's status changes.
- **Switching** asks the tool again what it needs, so a stale form cannot slip a required field past it, and gives each tied repository without a push target this container as its target. Team admins can move a repository's target in the team's settings. Switching back clears the targets.
- **Not built yet:** splits and merges of pushed tasks (they follow product-spec step 17), deleting a pushed item from the task panel when its task goes private, and Jira's bulk create.

### Budget

Push adds a create and a few updates per token task. On Jira that is small against the points budget, and up to 50 issues can be created in one request (`/rest/api/3/issue/bulk`). On a monday.com Standard account (1,000 calls a day) it is the main cost. Unbatched, 200 token tasks a day at about five calls each would use the whole cap. So push writes are batched on the link's debounce as above. As built, a monday.com create carries the item's first link (`create_item` with the link column), so a pushed task costs its create and about one refresh for the work after Tested. The busy day under Testing strategy, with its 50 tasks that name no item pushed, spends 510 calls where pull mode spends 411: just over half. Getting under half needs one of the choices under Open decisions. If monday.com counts a request carrying several mutations as one call (Verification strategy, stage 1), several items also share a request. The switch to push shows an estimate from the last 30 days of token tasks, and warns when it would pass half the day's calls.

### Disconnecting, and the key collision

- **Ambiently never deletes items it created,** except as offered for a task made private. Disconnecting removes its link and totals as in pull mode. The items themselves are the team's by then, and keep their `ambiently` label.
- **Two keys for one task.** Issues created in a Jira project tied to a board will often share the board's prefix, so Ambiently's PAY-12 and Jira's PAY-87 can name the same work. A branch named after Jira's PAY-87 must not select Ambiently's PAY-87, which is a different task. So the guard under Today's key matching breaks this rule must be in place before push mode is offered. The board card shows the Jira key beside Ambiently's.

## Receiving changes and text from the tools

Webhook deliveries and polled changes go through one path, built the way hook events are (`apps/web/src/lib/hooks.ts`, `services/worker/src/hooks.ts`):

1. **Receive.** A dashboard route, `POST /api/v1/integrations/{connection}`, checks each delivery: Jira's `X-Hub-Signature`, or the secret in monday.com's URL. It answers monday.com's `challenge`, drops a delivery ID it has already seen, and keeps only the fields Ambiently uses. It masks them, stores the event in `pms_event`, and answers at once. It never calls the tool or waits on the worker while the sender waits.
2. **Mask.** Text from a tool is treated like text from a harness. Issue and item titles, status labels and assignee names pass through the shared redaction rules (`packages/redaction/rules.json`, through the worker's `redact.ts`) and then `storable()`, which replaces NUL and lone surrogates. Descriptions, comments and pull request bodies are read for references and never stored. Titles are cut at 500 characters (proposal).
3. **Process.** The worker handles events in order of arrival, each on its own, so one that fails does not hold up the rest. An event that fails five times is dropped, and a note of it with no content is set aside on the call stream's `:dead` list, where `pnpm service status` shows it, as for hook events. Nothing is lost for good: the nightly check (Verification strategy) rereads every linked work item from the tool.
4. **Poll.** Polling writes through the same masking into the same table. The only difference the worker sees is a mark saying no webhook delivered the change, which is how missed webhooks are counted.
5. **Delete.** Handled events are deleted, and retention clears any left over. Events hold the tools' text, so they are payload class, like hook events (`retention.ts`). Titles and names on the reference copies are metadata class, and go with their connection.

**The product's own model calls.** Step 3 of How an association gets made asks the summarizer model which open work items' titles are close to a token task's. Those calls go through `model.ts` like every product call: under the system key, tagged `ambient-work:overhead` and `ambient-work:associate`, so the engine records them as overhead and never as work. Without a model, or with the org paused, step 3 is skipped; references and manual links still work.

**The kill switch** stops all of it. No tool is called, deliveries are answered and dropped, and neither the association step nor push mode runs. Once it is turned off, polling catches up.

## Connection lifecycle

**Connecting** is for org admins, in Settings → Integrations:

1. The admin clicks "Connect Jira" or "Connect monday.com", and authorizes Ambiently's app on the tool's own page, choosing the site or account there. The tool sends the browser back to the dashboard's callback, which checks that the request is this browser's, by this admin, within ten minutes, and exchanges the code for tokens.
2. Ambiently tests the tokens at once (Jira: `accessible-resources`, `GET /rest/api/3/myself` and the project list; monday.com: `me` and the board list) before anything is kept, and says plainly what failed.
3. The admin picks the projects or boards to connect, and for each monday.com board its status, assignee and link columns. Each starts in pull mode. Switching one to push is a separate step (see Choosing the mode).
4. Ambiently sets up the webhooks itself, as its app: one for the site's connected projects on Jira, and each board's on monday.com. Where Jira refuses, the page offers a URL and secret for an admin webhook. Until the first delivery arrives, the connection shows it is waiting for one and polling covers the gap.
5. Ambiently proposes ties by name, and runs the association step over the org's token tasks from the last 30 days, so recent work gets its links (proposal). That backfill writes links into the tool like any other link, within the budget. It never creates work items, whatever the mode.

**Credentials** (the app's tokens) are sealed with the org's key, bound to the connection's ID. That key is the per-org key in `org.payload_key`, wrapped by the deployment's master key (`seal` in `payload-crypto.ts`). A credential is never shown again, logged, or returned by any query. Webhook secrets are generated by Ambiently and sealed the same way.

**Reconnecting.** An admin clicks "Reconnect" and authorizes again; Ambiently tests the new tokens and replaces the old ones only if they reach the same site or account. A new webhook secret is accepted alongside the old one for 24 hours (proposal), then the old one stops working.

**When a credential stops working** (revoked, expired, or its permissions taken away), the first 401, or a refused token grant, puts the connection in `credential_failed`. A 403 refuses only the call it answered: Jira returns one for a single project's missing permission while the credential still works elsewhere (Verification strategy, stage 1). Syncing stops, with no retry storm; `pnpm service status` turns red, and org admins see it in the dashboard. Links stay as they are. Once a working credential is entered, polling catches up from where it stopped.

**When a project or board goes away** (deleted, archived, or out of the credential's reach), it is marked unreachable. Its work items are shown as stale, with their links and ties kept until an admin removes them.

**Disconnecting** is for org admins, for a whole connection or one project or board:

- Syncing stops. Ambiently deletes the webhooks it created, and tells the admin to delete Jira's admin webhook.
- The admin chooses whether to remove what Ambiently wrote in the tool: Jira's remote links (deleted by `globalId`), and monday.com's link and numbers column values. Removing is the default.
- Work items push mode created stay in the tool. Only Ambiently's link and totals on them go, with the rest.
- The credential, reference copies, ties and associations of that connection are deleted, and each removed association is recorded in its token task's activity log.
- Token tasks are untouched.

Reconnecting later starts fresh, with a new backfill. Deleting an org disconnects everything.

## Dashboard

All reads go through `lib/queries.ts` and `lib/settings-queries.ts`, and all writes through `lib/mutations.ts` and `lib/settings-mutations.ts`, scoped to what the viewer may see or administer.

| Screen | Who | What it shows and does |
| --- | --- | --- |
| Settings → Integrations (new, `settings/integrations`) | Org admins | Each connection with its state (connected, waiting for its first webhook, credential failing, paused, out of today's calls), when it last heard from the tool, and monday.com's calls left today. Each project or board's mode; for push mode, its issue type and required-field defaults or its group and status labels, the budget estimate, and creates the tool refused. Connect, rotate, switch modes and disconnect. Per Jira or monday.com connection, whether a project or board is made for each repository, and which ones were. While a connection is failing, a banner on every page tells org admins |
| A team's page (`settings/teams/[prefix]`) | Team admins, org admins | Each repository's ties with their source (learned, name, picked, set by hand, created) and proposals waiting, and which tie is its push target. Tie and untie |
| Task panel, Links | Anyone who can see the task; correcting needs the right to edit it | Linked work items with how and why each was linked, suggestions, and the corrections under Correcting associations. An item push mode created says so. "Create in Jira" or "Create in monday.com" when the task has no item |
| Work item page (new, `work-items/[id]`), where the tool's link leads | Anyone who can see at least one of its token tasks | The reference, title and status (the tool's own label), a link into the tool, and the totals. Its token tasks, each with owner, cost and how it was linked. Its history. For an item push mode created, which token task it was created for and which fields a person has taken over, with a way to clear each lock. A private token task counts in the totals but is listed only to those who may see it |
| Team review list | Team admins | Automatic links from the last 7 days, newest first, each correctable in one click |
| Board cards | Anyone who can see the board | A chip with the linked work item's reference (`PAY-142`), opening its page |

## Operations

**Metrics,** on the worker's existing Prometheus endpoint. The `tool` label is `jira`, `monday` or `github`:

| Metric | Type | Counts |
| --- | --- | --- |
| `ambient_pms_requests_total` | Counter | Calls to a tool's API, by `tool` and `outcome` (`ok`, `rate_limited`, `auth_failed`, `error`) |
| `ambient_pms_budget_remaining` | Gauge | What the tool says is left: monday.com's calls today, Jira's points where its headers report them, GitHub's requests this hour |
| `ambient_pms_budget_limit` | Gauge | The whole budget, where it is known, so an alert can say what share is left |
| `ambient_pms_missed_last_hour` | Gauge | Changes polling found in the last hour that no webhook had delivered, for `pnpm service status` |
| `ambient_pms_events_total` | Counter | Deliveries and polled changes, by `tool` and `outcome` (`stored`, `refused`, `duplicate`, `handled`, `set_aside`, `missed_by_webhook`) |
| `ambient_pms_oldest_event_seconds` | Gauge | Age of the oldest tool event not yet handled |
| `ambient_pms_connections` | Gauge | Connections by `tool` and `state` |
| `ambient_associations_total` | Counter | Links and suggestions by `tool`, `method` and `outcome` (`linked`, `suggested`, `accepted`, `dismissed`, `removed`) |
| `ambient_pms_link_writes_total` | Counter | Writes of Ambiently's link into a tool, by `tool` and `outcome` |
| `ambient_pms_item_writes_total` | Counter | Push mode's creates and field updates, by `tool`, `kind` (`create`, `title`, `description`, `status`) and `outcome` (`ok`, `locked`, `refused`, `rate_limited`, `error`) |
| `ambient_pms_drift_total` | Counter | Differences the nightly check found and repaired, by `tool` and `kind` (`link`, `copy`, `orphan`) |

**Alerts,** in `deploy/prometheus/alerts.yml`:

| Alert | Fires when | Severity |
| --- | --- | --- |
| `AmbientPmsCredentialFailing` | A connection has been in `credential_failed` for 10 minutes | Critical |
| `AmbientPmsWebhooksSilent` | Polling has found changes that no webhook delivered, for an hour | Warning |
| `AmbientPmsEventsWaiting` | The oldest tool event has waited more than 15 minutes | Warning |
| `AmbientPmsEventsSetAside` | Any tool event was set aside | Warning |
| `AmbientPmsBudgetLow` | Less than 20% of a tool's budget is left | Warning |
| `AmbientPmsCreatesRefused` | A push-mode container's creates have been refused for an hour (a required field or a permission changed) | Warning |
| `AmbientPmsDrift` | The nightly check repaired anything | Warning |

**`pnpm service status`** gains a row for each tool, read from the worker's metrics. It turns red when a connection's credential fails, an event is set aside, webhooks have gone silent while polling still finds changes (three or more such changes in the last hour, since one or two can be a webhook still in flight when the poll ran), or the day's budget is spent. As with the other red rows, the menu bar icon turns into a warning and posts a notification. `pnpm service retry` cannot give a dropped tool event back, and says so; the nightly check rereads its work item.

## Data model sketch (proposal)

| Entity | Key fields | Notes |
| --- | --- | --- |
| `pms_connection` | org, tool (`jira`, `monday`), tenant ID (cloud ID or account ID), site URL or slug, sealed credential, sealed webhook secrets (the current one and, during a rotation, the previous one), pinned API version, state (`waiting_for_webhook`, `connected`, `credential_failed`, `paused`), last change received at, polling cursor, connected by | One per connected Jira site or monday.com account. Credentials and secrets are sealed with the org's key |
| `pms_container` | org, connection, external ID, key or name, status field, assignee field, link field, state (`ok`, `unreachable`), mode (`pull`, `push`), and for push mode: issue type and required-field defaults (Jira), group (monday.com), a status for each of Ambiently's statuses | A Jira project or a monday.com board. The three field IDs matter only for monday.com boards. Mode defaults to `pull` |
| `pms_event` | org, connection, delivery ID, kind, masked fields, delivered or polled, received at, attempts | A change waiting for the worker; deleted once handled. Payload class for retention, like `hook_event` |
| `project_container` | org, repository (references `team_repo`, so it follows the rename from a bare name to the full one), container, source (`inferred`, `name`, `picked`, `admin`), push target, created by, created at | A tie. Unique per repository and container; at most one push target per repository. Read only by the association step and push mode |
| `work_item` | org, connection, container, external ID, reference (`PAY-142` or the item ID), URL, title, status category (`todo`, `in_progress`, `done`, `open`), status label, assignee names, updated at, deleted at, what Ambiently last wrote there and when, last checked at, created for (a token task, when push mode created it), locked fields | A reference copy, kept current by webhooks and checked nightly. Metadata class for retention; removed with its connection |
| `task_work_item` | org, task, work item, state (`linked`, `suggested`, `dismissed`, `removed`), method (branch, commit, PR, prompt, suggestion, manual, push, create), evidence (the reference and where it was found, or the suggestion's score), confidence, linked by, created at, removed or dismissed by and at, reason | The association. Many token tasks per work item. A removed or dismissed row stays, and is what stops the step from making it again. `push` is an item push mode created, `create` one a person created from the task panel. A `push` row in any state is what stops a token task from being given a second item |
| `link_block` | org, repository, branch, work item, created by, created at | Stops automatic links from a branch to a work item, for every later token task |

Cost per work item is the sum over its linked token tasks, computed from `task` rows, the same way card totals are summed from `call` rows. Ambiently also needs a page per work item for the link to point at: its token tasks, their owners, and the totals.

## Prerequisites: accounts for development

This section covers all three integrations: Jira and monday.com here, and GitHub (`spec/github-integration.md`). It was checked against each vendor's pages on Oct 14, 2026.

Building each integration needs its test accounts from the first day. Stage 1 of Verification strategy, which captures real responses and checks the design's claims, comes before any adapter is written, and whoever writes an adapter calls the real API by hand while doing it.

Running the tests needs no account. Unit, contract, replay, access and dashboard tests all use the fakes, which replay the recorded responses (Testing strategy, Fakes and fixtures), so any developer and CI can run them without credentials. Only these call a real tool:

- the stage 1 capture session;
- writing and debugging an adapter against the real API;
- refreshing fixtures when a tool changes a shape;
- the weekly live run;
- trying the dashboard against a real tool.

**In production, the sites and accounts are the customer's; the apps are Ambiently's.** A customer's admin authorizes Ambiently's Jira app on their site and Ambiently's monday.com app on their account (Connecting a Jira site, Connecting a monday.com account), as customers install Ambiently's GitHub App (`spec/github-integration.md`, Connecting GitHub). Ambiently owns the three production apps, registered apart from the development ones, and their client secrets. Where those secrets live for a deployment the customer runs is an open decision below.

Every account below is a test account that Ambiently owns. Each is registered to an address Ambiently controls, not a developer's own work address, so it outlives any one developer. None of them is a customer's or anyone's work account, and none holds work data. Everything is free except where noted under What costs money.

### For all three

- **A public HTTPS URL for webhooks.** A tunnel in front of the local dashboard's `POST /api/v1/integrations/{connection}`. As built (Oct 15, 2026): `AMBIENT_WEBHOOK_URL` names the ngrok account's own static domain, and `pnpm service` runs `ngrok http 4100` on it at login, behind a traffic policy (`deploy/ngrok-webhooks.yml`) that lets through only a `POST` to that route with a connection ID and answers everything else with a 404 at ngrok's edge, since the dashboard's sign-in is a development stub. The dashboard hands out and registers webhooks at that address, while the links written into the tools keep pointing at the dashboard. Jira accepts only HTTPS with a certificate from a globally trusted authority, on port 443 or one of its listed ports, and never port 80. A tunnel meets all of that. A production deployment is reached at its own address and sets neither.
- **Several test people.** Each tool needs more than one person, to make the changes "by a person" that the design must tell apart from the integration's own.
- **Credentials kept out of the repository.** They reach the live tests as `TEST_JIRA_*`, `TEST_MONDAY_*` and `TEST_GITHUB_*`. Each live test runs only when its variables are set, like the bucket test with `TEST_S3_ENDPOINT`. The weekly run reads them from the GitHub Actions secrets of Ambiently's own repository.
- **Webhook payloads are captured by hand,** through the tunnel, whenever fixtures are refreshed. The weekly run covers the API calls, not webhooks.

### Jira

| Account | For | Cost and limits | Notes |
| --- | --- | --- | --- |
| An Atlassian account | Signing in to everything below | Free | Whoever creates the developer site becomes its org admin and Jira admin. Every setup step below needs both roles |
| A cloud developer site (`go.atlassian.com/cloud-dev`) | The test Jira | Free. Jira Software for 5 users, Confluence for 5, Jira Service Management for 1 agent | "Developer instances should only be used for development and testing." No expiry is stated |
| A service account with an OAuth 2.0 credential | The live tests' and captures' identity, which need no one at a consent screen | Free. Every org gets 5 service accounts; Atlassian Guard Standard raises that to 250. They "do not count towards your user limit" | Needs centralized user management: if Users and Groups appear under Directory in Atlassian Administration, the org has it. Give it Jira access and, on the test projects, *Browse projects*, *Create issues*, *Edit issues*, *Transition issues*, *Link issues* and *Delete issues*. The client secret is shown once |
| A second OAuth 2.0 credential on the same service account | Revoking, to test `credential_failed` | Free | Revoking is permanent, so the working credential is never the one revoked |
| A second person | Renames and transitions made by a person (push mode's locks), and an assignee name on the reference copy | One of the site's 5 users | |

On the site itself, set up:

- **Issue linking**, turned on in the site's settings; remote links need it.
- **A company-managed project** with a required custom field and a workflow with a transition screen, for push mode's stage 1 rows.
- **A second project**, for the title-candidate check between a tied and an untied project.
- **An admin webhook**, which Jira admins create, pointed at the tunnel.

**Permissions need Standard.** On the Free plan, project permissions, roles and issue-level security cannot be configured. Without them, the service account cannot be denied a permission. Three things depend on that: a 403 from the tool, a project that falls out of the credential's reach, and naming the missing permission when push mode is switched on. An Atlassian moderator has said the developer bundle should include Standard's permission features, but developers have reported developer sites switched to Free. After creating the site, check its plan under Billing in Atlassian Administration. If it is Free, run those captures within a Standard trial (Atlassian's pages give 7 or 14 days); otherwise they are tested on the fakes only.

- **A development OAuth 2.0 (3LO) app** in Atlassian's Developer Console, owned by the person testing: its OAuth 2.0 authorization's callback URL `http://localhost:4100/api/v1/integrations/oauth/jira/callback`, and under Permissions, Jira API with the classic scopes `read:jira-work`, `write:jira-work`, `read:jira-user`, `manage:jira-webhook` and `manage:jira-configuration`. Its client ID and secret go in `.env` as `AMBIENT_JIRA_CLIENT_ID` and `AMBIENT_JIRA_CLIENT_SECRET`. Kept private: only its owner can authorize it, which is enough for one sandbox.

Not needed: Forge, Connect, a Marketplace listing, Atlassian Guard, an Organizations REST API key (People are not linked), or Jira Data Center.

### monday.com

| Account | For | Cost and limits | Notes |
| --- | --- | --- | --- |
| A developer account (the sandbox) | The test monday.com | Free. The Free plan with higher limits: up to 10 seats, 1,000 items per product, unlimited boards, 25,000 integration actions a month, 10,000,000 complexity points, every product. It has account-, column- and item-level permissions and private boards | "For development and testing only", kept apart from work data. No expiry is stated. Its daily call cap is not stated either, so the budget test assumes Standard's 1,000 |
| A service user | The integration's own identity, if service users hold up (stage 1) | Unknown: whether it takes a seat is a stage 1 question | In the `2026-10` schema (`create_service_user`) but not in the documentation found. Give it access to one private board, to check how it reaches private boards |
| A dedicated member, with its personal token | The live tests' and captures' identity, and a second person whose changes push mode's locks can tell from the authorizing admin's | One seat | A full member: viewers and guests have no API token. The token is under Developers → API token in the profile menu. Regenerating it invalidates the old one at once |
| A second person | Changes made by a person, and names in people columns | One seat | Usually the developer who owns the sandbox |

On the sandbox, set up:

- **A board for each scenario repository**, each with a status column, a people column and a link column.
- **A board that is not tied** to any repository, for item IDs from untied boards and for title candidates.
- **A private board**, for the service user's access check.
- **A board with a required column**, for push mode's stage 1 row.
- **monday dev's GitHub integration**, which the sandbox includes as one of every product. Connected to the GitHub test organization below, it answers the stage 1 question about branch names.

- **A development app** in monday.com's Developer Center: under OAuth, the redirect URL `http://localhost:4100/api/v1/integrations/oauth/monday/callback` and the scopes `me:read`, `account:read`, `boards:read`, `boards:write` and `webhooks:write`. Its client ID and secret go in `.env` as `AMBIENT_MONDAY_CLIENT_ID` and `AMBIENT_MONDAY_CLIENT_SECRET`.

Not needed: a Marketplace listing or a paid plan.

### GitHub

| Account | For | Cost and limits | Notes |
| --- | --- | --- | --- |
| Two GitHub users | An owner who installs the development app and signs in, and a member who opens, reviews and merges pull requests. GitHub does not let an author approve their own pull request | Free | The second user also signs in as a second person, and tries to finish an install the first one started |
| A test organization | Where the work happens: its repositories, the organization webhook and the development app | Free plan | Owned by Ambiently. An organization owner creates the organization webhook |
| Two public repositories in it | One listed on the development app's tokens and one not, to check that a narrowed token is refused | Free | Public, because on GitHub Free environments are only available in public repositories, and Deployed evidence needs the `production` environment. Private repositories would need GitHub Team. Public repositories also get Actions minutes free for the CI checks behind Tested |
| A development GitHub App | The app the relay holds during development: never the production app | Free | Registered under the test organization and made public, so a second organization can install it. The relay runs locally in development: installs and sign-ins travel through the browser, so it needs no public URL |
| A second organization | Installing the public app from outside, and checking that one deployment cannot get tokens for another's installation | Free | Owned by the second user |
| An Enterprise Cloud organization with SAML single sign-on | Only the stage 1 row on SAML identities | GitHub's docs describe a 30-day Enterprise Cloud trial that includes SAML single sign-on; it also needs an identity provider to connect to. Otherwise a design partner's organization, with their permission | Organization owners can read the audit log on any plan; reading it through the API needs Enterprise Cloud |
| An Enterprise Managed Users organization | Only the stage 1 row on Enterprise Managed Users | Not in the trial | A design partner's, with their permission |

**Needed only for production, not for development:**

- the production GitHub App;
- the relay's hosting and domain;
- a cloud account for the signing-only key service that holds the app's private key;
- a privacy policy for the public app.

These are open decisions in `spec/github-integration.md`.

### What costs money

Everything needed to develop all three integrations is free, with three exceptions:

1. **Jira's permission captures,** if the developer site turns out to be on the Free plan: a short Standard trial, or those tests stay on the fakes.
2. **GitHub's SAML row:** an Enterprise Cloud trial or a design partner.
3. **GitHub's Enterprise Managed Users row:** a design partner only.

Running the relay in production costs money too, but that is not development.

## Verification strategy

Verification runs in three stages: before building, while building, and in production.

### 1. Before building: check every claim the design rests on

Nothing in this document has been tried against a live Jira site or monday.com account. A capture session on the test accounts (see Prerequisites: accounts for development) checks each claim below. Its responses become the first fixtures, and its results settle which branch of the design is built. A claim that does not hold is corrected in this document before any adapter is written.

| Claim or question | How it is checked | If it holds | If not | Blocks |
| --- | --- | --- | --- | --- |
| A Jira service account can read projects and issues and write remote links | Create one on the developer site; call `/myself`, list projects, then create, read, update and delete a remote link by `globalId` | Built as designed | A dedicated member's API token, which the connect screen flags as tied to a person | The Jira connection |
| A service account takes no Jira seat | Compare the site's user count before and after | Nothing to say | Say so on the connect screen | Nothing |
| Points-based limits apply to service-account traffic | Read `X-RateLimit-*` and `Beta-RateLimit-Policy` on its responses | The budget counts points | The budget counts bursts only | Nothing |
| A service account can register dynamic webhooks | Try `POST /rest/api/3/webhook` | Offered in place of the admin webhook | The admin webhook, as designed | Nothing |
| Ambiently's Jira app can register a dynamic webhook at the dashboard's webhook URL, and its deliveries carry an HS256 JWT signed with the client secret | Connect through the app, pick a project, change an issue | Built as designed | The URL rule ("the same base URL as the app") or the JWT differs: an admin webhook, which the page already offers, and the check is corrected | Jira's webhooks (polling covers them) |
| A refreshed Jira refresh token works after the old one is spent, across the worker and the dashboard | Let an access token run out with both running; read the connection's state | Built as designed | Find what Atlassian refused; the row lock is the place to fix it | Nothing else |
| monday.com's app installs and authorizes through `force_install_if_needed`, and its token reads boards and makes webhooks with the scopes configured on the app | Connect through the app on the sandbox account | Built as designed | Request the scopes explicitly, or install the app by hand first | monday.com connections |
| Admin webhooks sign with `X-Hub-Signature` and carry the fields the adapter reads | Capture `jira:issue_created`, `jira:issue_updated` (status, assignee, summary) and `jira:issue_deleted` | Built as designed | Fix the check and the fields read | The Jira webhook route |
| monday.com service users work as the org credential | Create one, give it a private board, compare the seat count | Built as designed | A dedicated member's personal token | The monday.com connection |
| `create_webhook` works with that token, and needs a known board permission | Create each event's webhook; capture the `challenge` and every event | Built as designed | Name the permission on the connect screen | monday.com webhooks |
| Link columns can be set and cleared, status labels report `is_done`, and people columns read back as names | Capture each | Built as designed | Change the column handling | monday.com links |
| The daily call cap is per account or per token | Watch `RateLimit` across two tokens | Per token: the connection's own | Per account: shared with the customer's other integrations, so the budget assumes half | Nothing |
| A Jira service account can create issues with a project's required fields and transition them by status category | On a project with a required custom field and a workflow with a transition screen: read `createmeta`, create, then walk a transition into each category | Built as designed | Name the missing permission or field when push mode is switched on | Push mode on Jira |
| The integration's monday.com token can create items and set their description | Capture `create_item` and `set_item_description_content` on a board with a required column | Built as designed | Name the permission when push mode is switched on | Push mode on monday.com |
| Deliveries say who made a change (Jira's `user`, monday.com's `userId`) | Capture one change made by a person and one made by the integration | Locks as designed | Lock on any value Ambiently did not write in the last hour (proposal) | Nothing |
| monday.com counts a request carrying several mutations as one call | Send one and read `RateLimit` | Several items per request | Push mode on Standard runs on a longer debounce, and the switch warns | Nothing |
| monday.com's GitHub integration reads item IDs from branch names | Try it where monday dev's GitHub integration is available | Nothing changes | Nothing changes: every number is looked up anyway | Nothing |
| Title candidates without assignees are precise enough | The labeled evaluation set | Keep step 3 | Drop step 3; references, ties and manual links remain | Nothing |
| A real team's link writes fit the budget | `ambient_pms_link_writes_total` with the first design partners | Nothing changes | Lengthen the debounce | Nothing |

#### Results: Jira (Oct 15, 2026)

Captured against `benkarst.atlassian.net` (Jira Free, added Oct 15, 2026 to the org that holds the service account), with a service account's OAuth 2.0 client credentials and the classic scopes `read:jira-work`, `write:jira-work`, `read:jira-user`, `manage:jira-webhook`. The redacted responses are `services/worker/test/fixtures/jira-v3-kan-captured-2026-10-15.json`; `TEST_JIRA_PROJECT=KAN pnpm --filter @ambiently/worker capture jira` repeats the session. Every issue it created was deleted again.

| Claim or question | Outcome |
| --- | --- |
| A Jira service account can read projects and issues and write remote links | **Holds.** `myself`, project search, `search/jql`, create, edit, changelog, issue properties and delete all answered 2xx. A remote link is created, read back by `globalId` (as a single object, not a list), updated in place by the same `globalId`, and deleted. The service account needs Jira product access (Atlassian Administration → service account → Grant access → Jira: User) before `accessible-resources` lists the site; until then the token is valid and reaches nothing |
| A service account takes no Jira seat | **Likely.** It reports `accountType: "app"`, and the site's user list holds it among 13 app accounts beside 1 person. The seat count in Atlassian Administration has not been compared |
| Points-based limits apply to service-account traffic | **Not observed.** Responses carry only the burst limit (`RateLimit-Policy: "jira-burst-based";q=100;w=1`, `X-RateLimit-Limit` 200 to 350 by endpoint), no points headers. The budget counts bursts unless a 429 says otherwise |
| A service account can register dynamic webhooks | **No.** `POST /rest/api/3/webhook` and `GET` both answer 500 with an empty body. The admin webhook stands, as designed |
| Ambiently's Jira app can register a dynamic webhook at the dashboard's webhook URL, and its deliveries carry an HS256 JWT signed with the client secret | **Holds** (Oct 15, 2026). Connected through the app with the four classic scopes, KAN picked: Jira registered webhook 1 at the ngrok tunnel's address while the app's callback is on `localhost`, so "the same base URL as the app" did not refuse it. Creating and deleting an issue each delivered within seconds, with a bearer token the dashboard verified as HS256 with the client secret (both answered 202); the connection moved to `connected`, the copy was made and then marked deleted. Before the scopes were added to the app, Atlassian's consent page refused the request outright ("This app has requested Jira API scopes that have not been added to the app") |
| Admin webhooks sign with `X-Hub-Signature` and carry the fields the adapter reads | **Holds.** A Jira admin webhook (issue created, updated, deleted; JQL `project = KAN`; a secret) delivered six events through a tunnel. Every one carried `X-Hub-Signature: sha256=…`, which Ambiently's own check (`checkDelivery`) verified with the real secret, and `X-Atlassian-Webhook-Identifier`. The normalizer read each: status categories todo → in_progress → done, renames, and the deletion. Fixture: `jira-webhooks-captured-2026-10-15.json` |
| A Jira service account can create issues with a project's required fields and transition them by status category | **Holds.** In a company-managed space (`AC`) with a required short-text custom field, `createmeta` listed it (`customfield_10043`, type string); a create without it was refused with 400 and `errors` keyed by the field id; a create with a default succeeded; transitions by `to.statusCategory.key` moved it to In Progress and Done. The adapter reads `errors` by key: the messages arrived in the credential's language (Chinese). Deleting that issue was refused (403): a company-managed space's default permission scheme grants *Delete issues* to administrators only, and the Free plan cannot change it, so push mode's "delete the item" offer depends on the plan. Fixture: `jira-v3-ac-captured-2026-10-15.json` |
| Deliveries say who made a change | **Holds.** Each delivery's `user` names the actor: the service account's changes carry its account (`accountType: "app"`), a person's carry theirs (`"atlassian"`). Push mode's locks can tell the integration's writes from a person's |

Found along the way, and now part of the adapter's design:

- **Labels arrive in the credential's language.** The service account's locale was `zh_CN`, so statuses and transitions came back as 待办, 正在进行, 已完成. Choosing transitions by status category was unaffected. For the labels stored and shown, the adapter sends `X-Force-Accept-Language: true` with `Accept-Language` set to the org's language; with `en-US` the same statuses read To Do, In Progress, In Review, Done.
- **Jira refuses a DELETE without a Content-Type,** body or not ("Content-Type 'null' is not supported", 415). The adapter sends `Content-Type: application/json` on every request that is not a GET.
- **A search sees an issue written a moment before** when `reconcileIssues` names it.
- **Jira's onboarding names the first project's key itself** (`KAN` for "Payments"); keys are not always what a team would choose, which is one more reason ties are learned from references rather than guessed from names alone.

#### Results: monday.com (Oct 15, 2026)

Captured against the `ambiently` account (Pro tier, during its trial, one member) with that member's personal API token, on API version `2026-10`, against the board "My first project". The redacted responses are `services/worker/test/fixtures/monday-2026-10-captured-2026-10-15.json`; `pnpm --filter @ambiently/worker capture monday` repeats the session. The item it created, and the temporary link column it added because the board had none, were deleted again. monday answers 200 even when a query fails, so the capture reads each body's `errors`.

| Claim or question | Outcome |
| --- | --- |
| monday.com service users work as the org credential | **Not yet.** `create_service_user` made one (kind `service_user`); it takes no seat (active members stayed at 1, and it is not listed in User management). An admin can issue it a token (`regenerate_service_user_token`) and revoke it (`revoke_service_user_tokens`), but that token is refused for `me` and `create_item` ("missing required scopes") and can only read boards; nothing in the API or in Administration grants a service user scopes. The design falls back to a dedicated member's personal token, as stage 1 foresaw. The service user "Ambiently capture" is kept in the account for further tests, with no token issued. Fixture: `monday-2026-10-service-user-captured-2026-10-15.json` |
| `create_webhook` works with that token | **Holds.** Six webhooks on one board (create_item, change_name, change_column_value, change_status_column_value, item_archived, item_deleted) were created with a member's personal token and removed again. monday posted one challenge for the URL, then delivered create, rename, status changes and the deletion: unsigned, as expected for a personal token, so the secret in the URL is the only check, and each event carries a `triggerUuid` Ambiently now uses as the delivery id. Real shapes differ from the documentation: `create_pulse`, `update_name` (only `value.name`), `update_column_value` (a status column reports `columnType: "color"`, its label carries `is_done`), and `delete_pulse` (the item in `itemId`, not `pulseId`). The normalizer follows them, and marks which fields a delivery carried so a rename no longer resets a copy's status. Fixture: `monday-webhooks-captured-2026-10-15.json` |
| Link columns can be set and cleared, status labels report done, people columns read back as names | **Holds, with a correction.** A link column was created (`create_column(column_type: link)`), written as `{url, text}` through `change_multiple_column_values`, read back (`text` is "text - url", `value` is JSON with `changed_at`), overwritten in place, and cleared by writing `null`. People columns read back names in `text` and `personsAndTeams` ids in `value`. Status labels carry no `is_done` flag of their own: the column's `settings_str` lists `labels` by index and `done_colors`, the indexes of the done labels (`[1]`, "Done"). The adapter reads done-ness from `done_colors` |
| The daily call cap is per account or per token | **Open, and not visible in headers.** Responses carry `minuteRate` (1,335 a minute), `concurrency` (80) and `complexityMinute` (1,000,000 a minute) in `RateLimit` and `RateLimit-Policy`, with no daily figure. The budget has to count calls itself, or read the daily cap from `DAILY_LIMIT_EXCEEDED` when it hits |
| The integration's token can create items and set their description | **Create holds; description fails.** `create_item` works (the board has no required column). `set_item_description_content` answers `INTERNAL_SERVER_ERROR` every time, on API versions 2026-07, 2026-10 and 2027-01, for plain text and Markdown alike, on fresh items. Push mode cannot rely on it: the description goes into a long-text column picked when the board is switched to push mode, until monday's mutation works |
| monday.com counts a request carrying several mutations as one call | **Holds for the minute rate.** A request with two mutations took one from `minuteRate` (1,315 to 1,314) and 60,000 from `complexityMinute`. So several items can share a request; how it counts against the daily cap is unknown, since no header reports that |
| Deliveries say who made a change | **Not with a personal token.** Every delivery carries `userId`, but the integration's changes and the person's carried the same one, because the integration acted with that person's token. Locks need the integration to be a user of its own: a dedicated member, since service users cannot write yet |

Found along the way:

- **Search is fuzzy and lags.** Searching the board for the new item's exact name found nothing of it yet, and returned three unrelated items ("Task 1", "Task 2", "Task 3"). The picker shows search results as candidates to choose from, never as a match; an exact lookup goes by item id (`items(ids:)`).
- **Field names drift from the documentation.** `User` has no `is_guest`, `create_service_user` returns `{ user }`, `set_item_description_content` returns `{ success block_ids error }`, and search returns `{ results { id indexed_data live_data } }`. The adapter is written against the published schema of its pinned version, not against prose.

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
| Tool-blind invariant | Every replay scenario, run once with nothing connected, once with Jira and monday.com connected, tied, and full of work items whose titles match the work, and once more with every container in push mode, produces the same token tasks: the same boundaries, keys, titles, statuses, turns and costs, and the same same-task model calls. The one documented exception, a key in a connected Jira project's namespace no longer selecting Ambiently's task with that key, has its own scenario; elsewhere the connected site has no project sharing a board's prefix | Every commit | Identical |
| Association replay | New scripted sessions (below) end with the expected associations, suggestions and ties, and no others | Every commit | Output matches stored expectations; any diff is reviewed |
| Corrections | Removing, replacing, adding, accepting and dismissing behave as described; no correction changes a token task; a removed or dismissed pair, or a blocked branch, is never linked again; the tool's link is updated or removed; split and merge carry links as described | Every commit | All pass |
| Push | A token task with no link gets one item once it settles, never before; a token task with a link or a waiting suggestion gets none; private token tasks, Questions and work waiting for its person are never pushed; a token task is given at most one item automatically, even after that item is deleted or unlinked; a field a person changed in the tool is never written again, while the others still are; a refused transition is not retried until the status changes; split and merge behave as described; switching to push creates nothing for earlier token tasks, and switching back stops every write | Every commit | All pass |
| Access | Who may connect a site and switch a container's mode (org admins), tie a repository and pick its push target (its team's admins and org admins), and correct a token task's links or clear a push lock (whoever may edit the task); viewers and people outside the team cannot, and on a private task only its owner and the team's admins can; a forged or replayed webhook is refused | Every commit (`apps/web/test`) | All pass |
| Privacy | A canary string planted in every scenario's prompts and replies never appears in any request to the fakes; a private token task adds nothing to the totals written out; in push mode, requests carry only the fields under What push mode writes, and nothing for private token tasks; under the kill switch the association step and push mode do not run and neither tool is called | Every commit | Zero canary hits; zero calls under the kill switch |
| Budget | A simulated busy day for a 20-person team (200 token tasks, 50 linked work items, webhook traffic for each) stays under half of monday.com's 1,000 calls a day on Standard, and within Jira's points, in either mode | Every change to an adapter | Under budget |
| Failure injection | With either tool down, rate-limited, out of daily calls, or losing webhooks, model requests still succeed, nothing is linked twice (Jira's `globalId`, monday.com's column value), and polling repairs the reference copies once the tool is back | Before each minor release | Zero failed model requests; no duplicate links |
| Ingestion | Planted secrets (from `packages/redaction/vectors.json`) in titles and assignee names are masked before storage; NUL and lone surrogates come out as U+FFFD; descriptions and bodies are never stored; a duplicate delivery is dropped; an event that fails five times is dropped with a note that has no content, and the events behind it are still handled | Every commit | All pass |
| Model calls | Title comparisons go through `model.ts` under the system key with the overhead tags, and are recorded as overhead; they do not run under the kill switch or without a model, and references still link then | Every commit | All pass |
| Lifecycle | Connecting tests the credential and lists projects and boards; backfill links the last 30 days of token tasks; a rotated webhook secret's predecessor works through its grace period and not after; a 401 stops syncing in `credential_failed`, and a new credential catches up; a lost project is marked unreachable; disconnecting removes the webhooks, the links written in the tool when chosen, the credential and the reference copies, and leaves token tasks, and the items push mode created, unchanged; no query ever returns a credential | Every commit | All pass |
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
- **Push, no reference.** storefront is tied to a monday.com board in push mode. A session with no key fixes a bug, runs the tests and goes quiet. Expected: nothing created while it works; one item once it reaches Tested, with its title, description, mapped status label and link; no second item when more calls arrive.
- **Push, with a reference.** payments-api's Jira project is in push mode, and a branch names PAY-142. Expected: a link to PAY-142 by `branch`, and no new issue.
- **Push and a waiting suggestion.** A title candidate is suggested. Expected: no item while it waits, and none after it is accepted. In a second run, where it is dismissed, an item is created.
- **A person takes over a field.** In the fake, a person renames a pushed issue, then moves it to Done. Expected: the title, then the status, never written again; the description and totals still are; the token task unchanged.
- **A pushed item deleted.** Expected: the link removed, no new item, and the token task unchanged.
- **Splitting and merging a pushed task.** Expected: as under Splits, merges and private tasks, with the newer issue linked to the older as a duplicate on Jira.
- **Switching modes.** Expected: turning push on creates nothing for earlier token tasks; turning it off stops every write and keeps the items.

### Sandboxes and credentials

The test accounts, what each is for and what each costs, and how credentials reach the live tests, are under Prerequisites: accounts for development.

## Open decisions

The questions a real site can answer are in the table under Verification strategy, stage 1. These are left for a person to decide:

- [ ] Where do the OAuth apps' client secrets live for a deployment a customer runs themselves? Options: the hosted relay exchanges codes and refreshes tokens for every deployment (as it does for GitHub), or each customer registers their own Jira and monday.com apps and enters them in `.env`. Until decided, the deployment holds them, which suits only deployments Ambiently runs.
- [ ] Should cost per person ever be written into either tool?
- [ ] Are three agreeing references in 30 days the right point to learn a tie, and is a whole Jira project or board narrow enough in practice?
- [ ] Should a token task's owner be told when their work is linked automatically, or are the task panel and the team's review list enough?
- [ ] Is Jira Data Center wanted before its end of life?
- [ ] Should items push mode creates be assigned to the token task's owner? That means revisiting People are not linked.
- [ ] Is "Tested, or 30 minutes quiet" the right moment to create an item, and should small token tasks (under some cost or number of turns) never be pushed?
- [ ] Should push mode also update the status of work items people created, not only those Ambiently created?
- [ ] Should planned cards be pushed too, so work planned in Ambiently appears in the tool before an agent starts on it?
- [ ] Should a project or board Ambiently created for a repository be archived when the repository stops being used, and should monday.com boards be made private or shareable rather than public?
- [ ] Should a backfill over many repositories stop at some number of new projects per site and ask first?
- [ ] On a 1,000-call monday.com account, push mode on the busy day spends 51% of the day's calls. Should items there be created only once a task has been quiet for 30 minutes (no refresh needed afterwards: about 460 calls), or should several items' writes share a request, which helps only if monday.com counts such a request as one call against the daily cap (stage 1 could confirm it only for the minute rate)?

The proposals marked as such (the 500-character titles, the 30-day backfill, the 24-hour secret overlap, the alert thresholds, the 2% removal bar, the hourly link refresh on a 1,000-call monday.com account, the day a reference copy counts as confirmed, and in push mode the 30-minute settle, the 24-hour hold for a waiting suggestion and pushing only token tasks active after the switch) are starting points to confirm once real traffic is seen.

## Sources

- Jira Cloud REST API v3: [reference](https://developer.atlassian.com/cloud/jira/platform/rest/v3/intro/) and its [OpenAPI description](https://developer.atlassian.com/cloud/jira/platform/swagger-v3.v3.json) (users, issues, transitions, remote links, properties, worklogs, search, webhooks, changelogs)
- Atlassian on users and email: [Profile visibility overview](https://developer.atlassian.com/cloud/jira/platform/profile-visibility/), [Guidelines for requesting access to email address](https://community.developer.atlassian.com/t/guidelines-for-requesting-access-to-email-address/27603), [Organizations REST API: users](https://developer.atlassian.com/cloud/admin/organization/rest/api-group-users/), [User privacy guide for app developers](https://developer.atlassian.com/cloud/jira/platform/user-privacy-developer-guide/)
- Atlassian authentication: [OAuth 2.0 (3LO) apps](https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/), [Create OAuth 2.0 credential for service accounts](https://support.atlassian.com/user-management/docs/create-oauth-2-0-credential-for-service-accounts/), [AX-1723: service accounts and user limits](https://jira.atlassian.com/browse/AX-1723), [Getting ready for Connect end of support](https://www.atlassian.com/blog/developer/getting-ready-for-connect-end-of-support), [Service accounts in Data Center](https://confluence.atlassian.com/enterprise/how-service-accounts-work-in-data-center-1627556033.html)
- Jira webhooks and limits: [Jira Cloud webhooks](https://developer.atlassian.com/cloud/jira/platform/webhooks/), [Rate limiting](https://developer.atlassian.com/cloud/jira/platform/rate-limiting), [Evolving API rate limits](https://www.atlassian.com/blog/platform/evolving-api-rate-limits), [Jira Data Center end of life](https://www.atlassian.com/software/jira/update)
- monday.com API: [GraphQL schema](https://api.monday.com/v2/get_schema?format=sdl&version=2026-10) (users, items, column values, updates, timeline items, webhooks, service users, search), [Users](https://developer.monday.com/api-reference/reference/users), [Authentication](https://developer.monday.com/api-reference/docs/authentication), [Webhooks](https://developer.monday.com/api-reference/reference/webhooks), [Rate limits](https://developer.monday.com/api-reference/docs/rate-limits), [API versioning](https://developer.monday.com/api-reference/docs/api-versioning)
- Sandboxes: [monday.com developer sandbox account](https://developer.monday.com/api-reference/docs/developer-sandbox), [Free Atlassian developer instances (community)](https://community.atlassian.com/forums/Jira-questions/Free-development-instance-for-JIRA/qaq-p/893137)
- Prerequisites: [Atlassian Marketplace getting started (free developer instance)](https://developer.atlassian.com/platform/marketplace/getting-started/), [Understand service accounts](https://support.atlassian.com/user-management/docs/understand-service-accounts/), [Permissions limitations in Free Jira sites](https://support.atlassian.com/jira-cloud-administration/docs/permissions-and-issue-level-security-in-free-plans), [Developer sites switched to Free (developer community)](https://community.developer.atlassian.com/t/jira-cloud-what-site-to-use-for-testing-now-that-free-site-permissions-are-disabled/41481), [Default groups and permissions (centralized user management)](https://support.atlassian.com/user-management/docs/default-groups-and-permissions), [Jira Standard plan](https://www.atlassian.com/software/jira/standard), [monday.com authentication](https://developer.monday.com/api-reference/docs/authentication), [GitHub deployments and environments](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments), [Reviewing the audit log for your organization](https://docs.github.com/en/organizations/keeping-your-organization-secure/managing-security-settings-for-your-organization/reviewing-the-audit-log-for-your-organization), [Setting up a trial of GitHub Enterprise Cloud](https://docs.github.com/en/enterprise-server@3.9/admin/overview/setting-up-a-trial-of-github-enterprise-cloud)
- monday.com and GitHub: [The GitHub integration](https://support.monday.com/hc/en-us/articles/4413247738770/), [Connecting items to pull requests](https://support.monday.com/hc/en-us/articles/21561098689298-GitHub-integration-connecting-items-to-pull-requests)
