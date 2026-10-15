# GitHub integration: commits, pull requests and issues

Oct 14, 2026 · research notes, nothing built

This document works out how Ambiently's token tasks connect to what they produce and relate to on github.com: commits, pull requests and issues. It refines the product spec's GitHub app (spec: APIs, MCP server and integrations) and its GitHub identity rule (spec: Task ownership and attribution). It builds on `spec/pms-integration.md`, whose rule (token tasks come from usage, links come after), repository ties and association step it reuses. Connection decided Oct 14, 2026: customers install Ambiently's own GitHub App, and a small service Ambiently hosts, the relay, issues each deployment its tokens. GitHub is the only integration that needs the relay, so it is described here (see The relay).

Sources: GitHub's REST and webhook documentation, its published GraphQL schema (`https://docs.github.com/public/fpt/schema.docs.graphql`), and Claude Code's documentation, all read Oct 14, 2026. No call has been made against a live GitHub organization yet.

## Three kinds of link

- **Produced.** Commits a token task made, and pull requests it opened or pushed to. These are facts, read from the agent's own tool output and confirmed on GitHub, so they are linked automatically. They carry status evidence back to the token task: CI on the pull request, its merge, and its deployment (spec: Status model and inference).
- **Work items.** GitHub issues, treated exactly like Jira issues and monday.com items: linked after the token task is processed, never shaping it, never moving its status. GitHub Issues is a third adapter of the shape in `pms-integration.md`.
- **Not linked: agent work Ambiently never saw.** Claude Code marks its commits with a `Co-Authored-By` trailer and its pull requests with a "Generated with Claude Code" line by default (a person can change or remove both with the `attribution` setting). A marked commit that no token task produced is agent work that bypassed the router. It is counted as a coverage gap for the org, not linked to anything.

The rule from `pms-integration.md` holds: nothing on GitHub decides a token task's boundaries, title or team. Produced links follow from what the token task did; they do not define what it is.

## What Ambiently already sees, and what GitHub adds

`services/worker/src/signals.ts` reads the agent's shell commands today:

| Signal | Read from | Kept |
| --- | --- | --- |
| `commit` | `git commit` output | The SHA as printed (seven characters or more) and the branch |
| `push` | `git push` output | The branch |
| `pr_opened` | `gh pr create` output | The pull request's URL |
| `pr_merged` | `gh pr merge` | The URL, when the command or its output holds one |
| (repository) | `git remote -v` and similar output | `owner/repo` |

What that misses, and what GitHub answers:

| Gap | What GitHub answers it with |
| --- | --- |
| A SHA printed short | The full SHA, from the pull request's commits (`GET /repos/{owner}/{repo}/pulls/{pull_number}/commits`, at most 250) or from the push it arrived in |
| `gh pr merge 481` names a number, not a URL | The pull request, from the session's repository and the number |
| A pull request opened in the browser, or through a GitHub MCP tool rather than the shell | The open pull request whose head is a branch the token task pushed (`GET /repos/{owner}/{repo}/pulls?head=…`) |
| Squash and rebase merges create new SHAs | `merge_commit_sha`: the merge commit, the squashed commit, or the commit the base branch was rebased to |
| CI, merges and deployments happen on GitHub | Check runs and suites, commit statuses, the pull request's state, deployment statuses |
| Issues the work closes | The pull request's `closingIssuesReferences`, and issues' `linkedBranches` |
| Amended, rebased or force-pushed commits | Which of the token task's SHAs still exist in its pull request |

Three changes to signals follow. The `pr_opened` URL should also be read from a GitHub MCP tool that creates a pull request, by tool name, never from tools that only read. `gh pr merge` should keep the pull request's number when no URL is printed. And a commit's SHA should be kept in full whenever the output prints it in full.

## Associating commits and pull requests

**Commits.** A `commit` signal starts as seen. It becomes confirmed when GitHub shows a commit with that SHA (or the only one starting with it) in one of the repository's pull requests or pushes. It becomes rewritten when the branch moves on without it, after an amend, rebase or force push. A rewritten commit keeps its token task's link to the pull request, which is made by branch as well.

**Pull requests.** Linked automatically, strongest first:

1. **Created.** The token task's own tool output names the pull request (`gh pr create`, or a GitHub MCP tool).
2. **Branch.** The token task pushed the branch the pull request is opened from, in the same repository, or in a fork the session's remote names.
3. **Commits.** One of the token task's confirmed commits is in the pull request (`GET /repos/{owner}/{repo}/commits/{commit_sha}/pulls`).

A pull request can have several token tasks: two sessions on one branch, or an agent and a person taking turns. A token task can have several pull requests. Cost per pull request is the sum of its token tasks, as for work items. Commits a person made by hand on the same branch belong to the pull request, never to a token task.

**Merges.** When a pull request merges, its `merge_commit_sha` is recorded, so a deployment of that SHA later finds the pull request and, through it, the token tasks.

**Status evidence, through produced links only.** These signals are added with source `github` to every token task the pull request is linked to:

- **Tested:** the checks on the pull request's head commit pass (check runs and suites, and commit statuses).
- **Completed:** the pull request is opened or merged, per the team's `completedOn` rule.
- **Deployed:** a deployment status of `success` in the repository's production environment, on the merge commit or any commit of the pull request.

A link made by suggestion or by hand never carries evidence. Status still moves only on evidence (spec: Status model and inference).

**Cases to handle:**

- Stacked pull requests, where one pull request targets another's branch.
- Cherry-picks, which make new SHAs. These link only through a pull request.
- Reverts.
- Pull requests with more than 250 commits, read through the list-commits endpoint instead.
- Agents running in GitHub Actions. Their token tasks reach the router with the `x-ambient-work-actor` header (spec: Task ownership and attribution), and their branch and pull request link the same way as anyone else's.

## Associating issues

GitHub Issues is a third adapter of `pms-integration.md`'s shape:

| Concept | GitHub Issues |
| --- | --- |
| Tenant | An organization, through its installation of Ambiently's GitHub App |
| Container | The repository. A repository is always tied to its own issues. GitHub Projects can be tied too, like monday.com boards |
| Work item | Issue |
| Reference people write | `#123`, `owner/repo#123`, closing keywords, branches linked from the issue |
| Person | Numeric user ID; logins can be renamed |
| Status | `open`, or `closed` with a reason (completed, not planned). A tied Project's Status field, where there is one, gives In Progress |
| Assignee | A list |
| Org credential | Ambiently's app installation, with tokens from the relay |
| Per-person sign-in | Ambiently's app, through the relay |
| Link back | None by default. A comment notifies everyone watching; a commit status on the pull request needs write access, which v1 does not ask for |
| Hidden app data | None |
| Changes | Polling, or an organization webhook straight to the deployment |

Evidence, strongest first:

1. **A produced pull request's closing references.** `closingIssuesReferences` covers both closing keywords (close, closes, closed, fix, fixes, fixed, resolve, resolves, resolved) and issues linked by hand in the pull request's Development sidebar. Keywords count only on pull requests to the default branch. Linked automatically, method `closing_reference`.
2. **An issue's linked branch.** The issue's `linkedBranches` includes a branch the token task pushed. Such branches are made with "Create a branch" on the issue, or the `createLinkedBranch` mutation. Linked automatically, method `linked_branch`.
3. **A mention.** `#123` in a commit message, in the body of a pull request to another branch, in a branch name or in a prompt. A suggestion.
4. **An assignee candidate.** The token task's owner is assigned an open issue in the repository or a tied Project, with a close title. A suggestion.
5. **A person picks it.**

As with Jira, an issue never moves a token task's status, even when a produced pull request closes it.

Once GitHub is connected, Jira and monday.com references can also be read from produced pull requests' titles and bodies, which `gh pr create` does not always show. That matters for monday.com, whose GitHub integration asks for item IDs in pull request titles and descriptions.

## Correcting links

People correct issue links exactly as they correct Jira and monday.com links, from the task panel, the work item's page, the team's review list or the API (`pms-integration.md`, Correcting associations). Their corrections stick in the same way.

Commit and pull request links can be corrected the same way too, which matters more here, because a produced link carries status evidence:

- **Removing a produced link withdraws its evidence.** The signals that came through that pull request (its checks, its merge, its deployments) no longer count for the token task. The task's status is recomputed from what remains, as `status.ts` always does, and a field a person has locked stays as they set it.
- **A pull request a person adds carries no evidence.** It is shown, and its cost is counted toward it, but only work the token task itself produced can move its status. A person who knows better moves the status by hand, which locks the field as usual.
- **Removed links stay removed.** The step never links that pull request to that token task again, by created, branch or commits.

## Which GitHub user is each person

GitHub users are stored by numeric ID, since logins change. Attribution is the only purpose: who opened, reviewed or merged a pull request, and whose issues are candidates. A mapping never grants access to anything.

| Method | What it needs | What it returns | Who vouches |
| --- | --- | --- | --- |
| The org's SAML identities | An organization with SAML single sign-on (GitHub Enterprise Cloud); the app's Members permission | `organization.samlIdentityProvider.externalIdentities` pairs each member's `user` with their IdP `nameId`, `username` and `emails`, filterable by `login` or `userName` | The company's identity provider, for everyone at once |
| The person signs in to GitHub through the relay | Nothing from the customer; one click per person | `GET /user` gives the ID and login; `GET /user/emails` (Email addresses: read) gives the verified emails | GitHub, with the person's consent |
| A no-reply commit email | A commit by `<id>+<login>@users.noreply.github.com` | The user ID inside the address | GitHub's format; a suggestion for an admin |
| A commit's author email | Any commit | An address anyone can type into git | Nobody: a suggestion only |
| An admin maps the person | The dashboard | The admin's choice | The admin |

A person's verified emails from sign-in are recorded as their commit emails (`user.commit_emails`), as the product spec already plans. The organization's member list and public profile emails do not help: the first has no emails, and `User.email` is only "the user's publicly visible profile email".

## Connecting GitHub (decided Oct 14, 2026)

GitHub has no service accounts; the GitHub way to give software its own access is an app. Customers install Ambiently's own GitHub App on their organization and choose its repositories. Nothing is registered by the customer. The hosted relay keeps the app's private key and issues each deployment short-lived tokens for its own installation.

### The app

It is public, so any organization can install it without a Marketplace listing, and an organization owner installs it. Read-only in v1:

| Permission | Level | For |
| --- | --- | --- |
| Metadata | Repository, read | Required by GitHub |
| Pull requests | Repository, read | Pull requests, their commits, the pull requests a commit is in |
| Issues | Repository, read | Issues, their timelines and linked branches |
| Checks | Repository, read | Check runs and suites (Tested) |
| Commit statuses | Repository, read | Commit statuses (Tested) |
| Deployments | Repository, read | Deployment statuses (Deployed) |
| Members | Organization, read | SAML identities |
| Email addresses | Account, read | People signing in |

No Contents permission, so the app cannot read files, branches' trees or `push` events. "Pull requests: read" does include a pull request's changed files (`GET /repos/{owner}/{repo}/pulls/{pull_number}/files`), and with them its diff. Ambiently does not read that endpoint, but the permission allows it.

Writing back (a commit status on a produced pull request, say "3 agent tasks · 2.4M tokens · $8.10", linking to Ambiently) would need Commit statuses: write. That is left for later: changing an app's permissions asks every installation to approve again.

### Installing

GitHub warns that the `installation_id` it passes to an app's setup URL can be spoofed, and says to confirm it with the installing user's own token. So:

1. An org admin clicks "Install on GitHub" in their deployment's dashboard. The deployment sends the browser to the relay with a request signed with its key (see The relay).
2. The relay sends the browser to the app's installation page, with user authorization during installation turned on.
3. GitHub returns the browser to the relay with a code and the `installation_id`. The relay exchanges the code for the installer's token, checks with `GET /user/installations` that the installation is theirs, and drops the token.
4. The relay binds that installation to the deployment, and returns the browser to the deployment with a signed statement naming the installation and the organization.

**Matching an install to its deployment.** Before sending the browser to GitHub, the relay sets a short-lived, HttpOnly session cookie on its own domain. GitHub returns the browser to the relay's setup URL, so the cookie comes back with it, and the relay matches the install by the cookie. Whether GitHub also passes a `state` through installation is unconfirmed (see Verification strategy); if it does, the two must agree. Either way the cookie is built, so the answer does not block the relay. It is also what stops anyone from finishing, in their own browser, an install someone else started.

An installation is bound to one deployment. Moving it to another takes a fresh, verified install by an owner. An owner can suspend or uninstall the app on GitHub at any time, which ends all access at once.

### Tokens

The deployment asks the relay for a token, signing the request with its key. The relay checks that the installation is bound to that deployment. It then signs a JWT with the app's key and calls `POST /app/installations/{installation_id}/access_tokens`, narrowing the token to the deployment's chosen repositories (`repository_ids`, at most 500 per token) and to read permissions. GitHub's token lasts an hour; the deployment asks for the next one before it runs out. The relay records each grant (deployment, installation, repositories, permissions, time), never the token.

Proposal: the private key lives in a cloud key service that only signs, so the relay never holds the key itself, and unusual grant patterns raise an alert.

### Why a hosted service for GitHub

Jira and monday.com connect on each customer's own credentials, with nothing hosted (`pms-integration.md`). GitHub cannot, because it has no service accounts. Two things that would count against a hosted service for Atlassian do not apply here: GitHub's limits are per installation, not one pool per app, and an installation belongs to the organization, not to whoever installed it. What it costs:

- **Outages.** If the relay is down, GitHub syncing pauses when the current token runs out, and catches up from where it stopped once the relay is back. Model calls and everything else are unaffected.
- **Reach.** Anyone who could make the relay sign could read the pull requests (diffs included), issues, checks and deployments of every organization that installed the app. The signing-only key, the per-deployment binding, narrow tokens, the grant record and owners' ability to suspend the app are what stand against that.

### Getting changes

- **The app's webhooks are off.** An app has one webhook URL, which would be the relay's: it would then carry every customer's pull request titles, commit messages and branch names.
- **Polling** with conditional requests, which cost nothing against the limit when GitHub answers `304` to an authorized request, at no less than any `x-poll-interval` GitHub asks for. Repositories with open produced pull requests are polled every minute or so, the rest less often, and GraphQL batches a pull request with its closing issues and checks.
- **An organization webhook,** optional, for deployments GitHub can reach. An owner creates it in the organization's settings, pointing straight at the deployment, with a secret checked against `X-Hub-Signature-256`. GitHub does not retry a failed delivery (a delivery fails after 10 seconds), so polling continues underneath. The events: `pull_request`, `pull_request_review`, `issues`, `check_run`, `check_suite`, `status`, `deployment_status`.

### Rate limits

- **Per installation:** 5,000 requests an hour, plus 50 for each repository and each organization user beyond 20, up to 12,500. Installations on GitHub Enterprise Cloud organizations get 15,000.
- **Secondary limits:** 100 concurrent requests, 900 points a minute for REST and 2,000 for GraphQL.
- **Out of scope:** GitHub Enterprise Server, and Enterprise Cloud with data residency (its own host), until someone asks.

## The relay

A small service Ambiently hosts, and the only part of Ambiently that runs outside the customer's cloud. It exists for GitHub alone.

- **What it holds:**
  - the GitHub App's private key, in a signing-only key service (proposal);
  - the app's client secret, for people signing in;
  - a registry of deployments (ID, name, return URLs, public key);
  - each installation's binding to its deployment;
  - each install or sign-in in progress, for at most 10 minutes.

  It keeps no one's token, and records grants without them.
- **What it does:** binds installations (Installing, above), grants installation tokens (Tokens, above), and signs people in to GitHub (below). It never receives webhooks and never reads a repository itself.

**Registering a deployment.** A deployment makes a key pair when it first starts, and registers its public key, name and return URLs with the relay, using a registration token Ambiently issues to the customer. Registration is what keeps the relay from serving a site that only claims to be Ambiently; the page the relay shows before sending anyone to GitHub, which names the deployment, is the second guard. A deployment rotates its key by registering again. The relay's URL and the registration token reach the deployment as `AMBIENT_` settings, like any other.

**Signing a person in**

1. A person clicks "Connect your GitHub account" in their deployment's dashboard. The deployment makes a one-time nonce tied to their dashboard session and sends the browser to the relay with its deployment ID, the nonce and its return URL, signed with the deployment's private key.
2. The relay checks the signature and that the return URL is registered to that deployment. It shows a one-line page naming the deployment ("Continue to GitHub to connect your account to Acme's Ambiently"), keeps the request under a random `state`, and sends the browser to GitHub to authorize the app.
3. The person approves on GitHub.
4. GitHub returns the browser to the relay with a code. The relay exchanges it with the app's client secret, reads `GET /user` and `GET /user/emails`, and drops the token.
5. The relay posts the browser back to the deployment's return URL with a statement it has signed: addressed to the deployment's ID, carrying the nonce, the GitHub user ID, login and verified emails, and expiring in five minutes.
6. The deployment checks the signature against the relay's published keys, the addressee, the nonce (used once, by the same dashboard session) and the expiry, then records the account (`github_account`, source `sign_in`).

Installs and sign-ins travel through the browser, so they need no inbound access to the deployment, and token grants are requests the deployment makes. The relay never calls a deployment; a deployment only calls the relay and fetches its public keys.

**Publishing the app.** One public GitHub App, which needs no Marketplace listing, and a privacy policy covering what the relay handles. That is installation IDs and organization names, and, for each person signing in, their GitHub ID, login and verified emails for the length of the request.

## Receiving changes and text from GitHub

GitHub's changes take the same path as Jira's and monday.com's (`pms-integration.md`, Receiving changes and text from the tools). Organization webhook deliveries arrive at `POST /api/v1/integrations/{connection}`, are checked against `X-Hub-Signature-256`, and are deduplicated on `X-GitHub-Delivery`. Polled changes are written to the same `pms_event` table. The worker handles each event on its own, and sets aside a note with no content for any event it gives up on.

What is kept of GitHub's text:

- Pull request titles, issue titles, branch names, labels and logins are masked with the shared redaction rules and `storable()` before they are stored.
- Pull request bodies and commit messages are read for references (closing keywords, `#123`, Jira keys, monday.com item IDs) and never stored. Only the references found, and where, are kept as evidence.
- Nothing from a pull request's files or diff is read.

Issue title candidates use the same overhead model calls as Jira's (`ambient-work:associate`). The kill switch stops GitHub calls, token requests and evidence alike. Deliveries are answered and dropped, and polling catches up once the switch is off.

## Connection lifecycle

- **After installing** (Connecting GitHub, Installing), the deployment lists the installation's repositories (`GET /installation/repositories`), and the org admin picks those Ambiently reads. Each repository is tied to its own issues from the start. Ambiently then runs the 30-day backfill, as for Jira.
- **Repositories added or removed on GitHub** are picked up at the next token grant. The deployment rereads the installation's repositories, marks removed ones unreachable, and offers new ones to the admin.
- **When tokens stop coming:**
  - **The relay is unreachable:** syncing pauses when the current token runs out (state `no_token`) and resumes from its cursor.
  - **An owner suspended the app:** GitHub refuses the grant with 403, and the connection goes to `suspended`. It resumes by itself when the owner lifts the suspension.
  - **The installation is gone:** GitHub answers 404, and the connection goes to `uninstalled`. The relay drops its binding, and only a fresh install brings it back.

  Each of these turns the status row red and shows in Settings.
- **Disconnecting** (org admins) stops syncing, removes the binding at the relay, and asks the admin to uninstall the app on GitHub, which Ambiently cannot do itself. The connection's reference copies, ties and links are deleted, and each removed link is recorded in its token task's activity log. The `signal` rows that GitHub evidence made stay, so no status moves backwards. Nothing is written to GitHub in v1, so nothing there needs removing.
- **People's GitHub accounts.** A person can disconnect their own GitHub account in the dashboard, which deletes their `github_account` row; an org admin can remove anyone's.
- **Keys:**
  - **The GitHub App's private key.** GitHub allows up to 25 private keys per app, "to rotate keys without downtime". A new key is added in the signing service, the relay switches to it, and the old one is revoked on GitHub (proposal: yearly, and at once on any suspicion).
  - **The relay's own signing keys** for its statements are published before their first use, so a deployment that caches the published keys never meets one it does not know.
  - **A deployment's key** rotates when it registers again (The relay).
  - **An organization webhook's secret** rotates the way Jira's admin webhook secret does: the old one keeps working for 24 hours.

## Dashboard

As in `pms-integration.md`, every read and write goes through the scoped query and mutation modules.

| Screen | Who | What it shows and does |
| --- | --- | --- |
| Settings → Integrations, GitHub | Org admins | Install on GitHub. The organization and the repositories read, the token's state and when it was last granted, the optional organization webhook's URL and secret, and disconnect |
| The Setup page | Every person | "Connect your GitHub account", the account connected, and disconnect |
| Settings → People | Org admins | Each person's GitHub account and its source (SAML, signed in, or mapped by an admin), and suggestions from no-reply and commit emails to accept |
| Task panel, Links | As in `pms-integration.md` | Pull requests and commits with how each was linked (`created`, `branch`, `commits`) and the evidence each carried (checks, merge, deployment). Issues appear as work items. Corrections as under Correcting links |
| Work item page | As in `pms-integration.md` | For issues |

## Operations

GitHub reports into the shared metrics with `tool="github"` (`pms-integration.md`, Operations), its budget read from `x-ratelimit-remaining`. Besides those:

| Metric | Type | Counts |
| --- | --- | --- |
| `ambient_github_token_grants_total` | Counter | Token requests to the relay, by `outcome` (`granted`, `relay_unreachable`, `suspended`, `uninstalled`, `refused`) |
| `ambient_github_token_seconds_left` | Gauge | Time left on the current installation token |
| `ambient_github_commits_unconfirmed` | Gauge | Commit signals more than a day old that GitHub has neither confirmed nor marked rewritten |
| `ambient_github_untracked_agent_commits_total` | Counter | Commits with an agent's trailer that no token task produced |

| Alert | Fires when | Severity |
| --- | --- | --- |
| `AmbientGithubNoToken` | No valid installation token for 15 minutes | Critical |
| `AmbientGithubSuspended` | An installation is suspended or uninstalled | Warning |
| `AmbientGithubCommitsUnconfirmed` | More than 10% of a day's commit signals are unconfirmed (proposal) | Warning |

The relay has its own metrics and alerts, which Ambiently operates: grants by deployment and outcome, refused requests by reason, sign-ins, and the signing service's errors.

- `AmbientRelayGrantsUnusual` fires when a deployment asks for tokens far more often than once an hour, or for repositories it was not granted before.
- `AmbientRelayRefusals` fires when refused requests jump.

`pnpm service status` turns the `github` row red when there is no token, the installation is suspended or uninstalled, or a GitHub event is set aside.

## Data model sketch (proposal)

These add to the tables in `pms-integration.md`, which GitHub reuses:

- `pms_connection`, with tool `github`: the installation ID and organization, and the states `no_token`, `suspended` and `uninstalled` besides the shared ones.
- `pms_container`, for repositories and Projects.
- `pms_event`, for webhook deliveries and polled changes.
- `project_container`.
- `work_item`, for issues.
- `task_work_item`, gaining the methods `closing_reference` and `linked_branch`.

The relay keeps its own small store: deployments, installation bindings and the grant record.

| Entity | Key fields | Notes |
| --- | --- | --- |
| `github_account` | org, user, GitHub user ID, login, verified emails, source (`saml`, `sign_in`, `admin`), created at | Which person a GitHub account is. Decides attribution, never access |
| `pull_request` | org, connection, repository, number, node ID, title, state (open, closed, merged), draft, head repository, head ref, head SHA, base ref, merge commit SHA, author's GitHub user ID, opened, merged and closed at, updated at | A reference copy. Metadata class for retention |
| `task_pull_request` | org, task, pull request, state (`linked`, `removed`), method (`created`, `branch`, `commits`, `manual`), linked by, created at, removed by and at, reason | Produced links carry status evidence; manual ones do not. A removed row stays, so the link is not made again |
| `task_commit` | org, task, repository, SHA as seen, full SHA, signal, pull request, state (`seen`, `confirmed`, `rewritten`), confirmed at | One per commit a token task made. Lets a deployment by SHA find its token tasks |

GitHub's evidence lands as ordinary `signal` rows with source `github`, which the schema already allows.

## Verification strategy

The same three stages as in `pms-integration.md`.

### 1. Before building: check every claim the design rests on

A capture session on the sandbox organization, with the development app, checks these claims. Its responses become the first fixtures.

| Claim or question | How it is checked | If it holds | If not | Blocks |
| --- | --- | --- | --- | --- |
| GitHub passes a `state` through installation to the setup URL | Install the development app with a `state` | Checked alongside the relay's cookie | The cookie alone matches the install | Nothing: the cookie is built either way |
| `GET /user/installations` lists an installation for the owner who just installed it | Install, then call it with their token | Built as designed | Find another check before building the relay | The relay's install binding |
| A token narrowed by `repository_ids` and to read permissions is refused everywhere else | Use one on an unlisted repository, and for a write | Built as designed | Do not rely on narrowing, and say so in the privacy policy | The relay's token grants |
| `Pull requests: read` can read `/pulls/{pull_number}/files` | Call it with a narrowed token | The warning under The app stands | Remove the warning | Nothing |
| A `304` to an authorized conditional request does not count against the limit | Watch `x-ratelimit-remaining` across repeated requests | Poll as designed | Poll less often | Nothing |
| `merge_commit_sha` is as documented for merge, squash and rebase | Merge one pull request each way | Built as designed | Fix the merge handling | Deployed evidence |
| `closingIssuesReferences` holds both keywords and sidebar links, and `linkedBranches` holds branches made with "Create a branch" | Make each | Built as designed | Read the issue timeline instead | Issue links |
| Organization webhooks sign with `X-Hub-Signature-256` and carry the events listed | Capture each event through a tunnel | Built as designed | Fix the check | Organization webhooks |
| What GitHub's organization audit log records of the app's reads | Read the sandbox organization's audit log after a day of polling | Tell customers how to audit Ambiently | Tell customers what they cannot see | Nothing |
| SAML identities can be read with the Members permission | Needs an Enterprise Cloud organization with SAML: a design partner's, with their permission | Built as designed | Sign-in and admin mapping only | Nothing |
| Enterprise Managed Users organizations can install the app and sign in | A design partner on Enterprise Managed Users | Supported | Documented as unsupported | Nothing |

### 2. While building: tests

The Testing strategy below. Each claim from stage 1 becomes a fixture, and the weekly live run checks them again.

### 3. In production: check continuously, and never quietly

- **Commit confirmation.** Every commit signal is confirmed or marked rewritten within a day. A rising unconfirmed share (`AmbientGithubCommitsUnconfirmed`) means SHAs are being read wrongly or polling is missing repositories.
- **An evidence spot check.** Each night, a sample of produced pull requests whose evidence moved a status is reread from GitHub: their state, merge commit, check conclusions and deployment statuses are compared with the signals recorded. Mismatches are counted in `ambient_pms_drift_total` (`kind` `evidence`) and raise `AmbientPmsDrift`.
- **Grant reconciliation.** Each day the deployment fetches the relay's grant record for its own installation and compares it with the tokens it received. A grant it never received means something else asked in its name, and raises an alert on both sides.
- **Untracked agent work.** Its share is shown to org admins; a rising share means people are working around the router.
- **Link precision.** People should almost never remove a produced link, and a removal is investigated as a bug. Issue links are measured as Jira's are.

## Testing strategy

The risks are the same two as in `pms-integration.md`: connecting GitHub must not change token tasks, and links must be right. GitHub adds a third: its evidence moves statuses, so a wrong produced link would move the wrong card. Nothing in the default test run calls github.com.

### Fakes and fixtures

- **Recorded fixtures,** captured from a sandbox organization with names, emails and IDs replaced: REST responses (pull requests, their commits, the pull requests of a commit, check runs and suites, statuses, deployments and their statuses, issues and timelines), GraphQL responses (`closingIssuesReferences`, `linkedBranches`, `externalIdentities`), and organization webhook payloads. They live in `services/worker/test/fixtures/` and are captured again before an adapter changes for a new shape.
- **A fake GitHub** that models just enough git: repositories, branches, commits with SHAs, pull requests, and merges of all three kinds, each producing the SHAs GitHub would (a merge commit, one squashed commit, or rebased commits). It also models force pushes, checks, statuses, deployments, issues with closing references and linked branches, and SAML identities. It answers `304` to repeated conditional requests and does not count them. It fails on demand: 401, 404, secondary-limit 403 and 429 with `retry-after`, 5xx, and webhooks that never arrive. It counts every request, for the budget test.
- **A fake relay** that binds installations, grants tokens and signs sign-in statements with a test key, for the deployment's side.

### Layers

| Layer | What it proves | Runs | Pass bar |
| --- | --- | --- | --- |
| Unit | Resolving short SHAs, uniquely or not at all; reading pull request numbers and URLs from `gh` output and GitHub MCP tool results; reading `#123`, `owner/repo#123` and closing keywords; status normalization; `X-Hub-Signature-256`; the relay's statements (signature, addressee, a reused nonce, a nonce from another session, expiry); backoff on primary and secondary limits | Every commit | All pass |
| Contract | Each recorded response and payload is read correctly | Every commit | All pass |
| GitHub-blind invariant | Every replay scenario, run without and with GitHub connected, produces the same token tasks: boundaries, keys, titles, turns and costs. Statuses differ only where a GitHub signal justifies it, and each such difference is in the scenario's expectations | Every commit | Identical, apart from the listed status moves |
| Association replay | The scenarios below end with the expected commit, pull request and issue links, statuses and suggestions, and no others | Every commit | Output matches stored expectations; any diff is reviewed |
| Evidence | Only produced links carry evidence; an issue link never moves a status; `completedOn` is honored; a deployment of a squashed commit reaches the token tasks; removing a produced link withdraws its evidence and recomputes the status, leaving locked fields alone; a pull request added by hand moves nothing | Every commit | All pass |
| Identity | SAML identities match on `nameId` or verified emails only; sign-in through the fake relay records the verified emails as commit emails; a no-reply address and a commit author email only ever suggest | Every commit | All pass |
| Relay | Unregistered deployments and return URLs are refused (no open redirect), and a `state` is used once and expires. Installs are bound only after `GET /user/installations` confirms them, and a spoofed `installation_id` is refused. Tokens go only to the installation's own deployment, narrowed to its repositories and read permissions. No token is stored or logged. With the relay down, syncing pauses and resumes from its cursor without duplicates | Every commit, in the relay's code | All pass |
| Access and privacy | Who may install or remove the app (org admins) and tie repositories; no prompt or reply canary ever reaches GitHub; nothing is written to GitHub; under the kill switch no GitHub call is made and no evidence is applied | Every commit | All pass |
| Budget | Polling a 50-repository organization for a working day stays well under its hourly limit in counted (non-`304`) requests | Every change to the adapter | Under half the limit |
| Failure injection | With GitHub down, rate-limited or its webhooks lost, model requests still succeed, nothing is linked twice, and polling catches up | Before each minor release | Zero failed model requests; no duplicate links |
| Ingestion | Planted secrets in pull request titles, branch names and issue titles are masked; bodies and commit messages are never stored, only the references found; a duplicate `X-GitHub-Delivery` is dropped; one failing event does not hold up the rest | Every commit | All pass |
| Lifecycle | Repositories added and removed on GitHub are picked up at the next grant; suspension and uninstall move the connection to `suspended` and `uninstalled`, and lifting a suspension restores it; disconnecting leaves statuses where evidence put them; a person disconnecting their GitHub account removes only their own mapping; an organization webhook's old secret works through its overlap and not after | Every commit | All pass |
| Key rotation | With two app private keys, the relay switches with no failed grant; deployments accept a statement signed with the relay's next key once it is published, and refuse one signed with a key never published | Every commit, in the relay's code | All pass |
| Operations | Each failure moves the right metric, fires the right alert and turns the `github` row red; the relay's unusual-grant alert fires on a burst of grants and on a new set of repositories | Every commit | All pass |
| Production checks | The evidence spot check finds a pull request whose merge or checks changed on GitHub after Ambiently recorded them; grant reconciliation flags a grant the deployment never received | Every commit | All pass |
| Dashboard | In `apps/web/test`: only org admins install, choose repositories or disconnect, and a person disconnects only their own GitHub account. In a browser, once the repo has browser tests: installing through the fake relay, choosing repositories, connecting a person's account and correcting a pull request link, with light and dark screenshots and accessibility checks | Every commit | All pass |
| Labeled evaluation | Issue suggestions on design partners' sessions, labeled with the right issue or none | Every change to the association step | Produced links: 100% precision; issue suggestions as in `pms-integration.md` |
| Live sandbox | The adapter against a real organization: branches, commits, pull requests with closing keywords and linked branches, all three merge methods, a deployment with statuses | Weekly, and before each release | All pass; a changed shape is captured into fixtures first |
| Install and sign-in, end to end | An owner installs the development app through the relay, and a person signs in, on GitHub's real pages | Before each release, by hand | All pass |

### Scenarios to add

The seed's scenarios already make GitHub activity: in `flakyLoginTest` Dana commits `3f9c2ab` on `fix-flaky-login-test`, pushes and opens pull request 481, and in `flakyLoginDeploy` it is squash-merged and deployed. The fake GitHub is seeded to match, and new scripted sessions cover the rest:

- **The seed's flow, confirmed.** Pull request 481 has head `fix-flaky-login-test` and commit `3f9c2ab…`; checks pass; a squash merge creates a new SHA; a deployment of that SHA succeeds in production. Expected: the pull request linked `created`, the commit confirmed, then Tested, Completed and Deployed from GitHub's evidence. A variant with no deploy script in the session still reaches Deployed from the deployment status.
- **Opened in the browser.** The agent pushes `retry-uploads` and stops. A person opens the pull request on GitHub. Expected: linked by `branch`.
- **Opened through a GitHub MCP tool.** No shell command at all. Expected: linked `created` from the tool's result.
- **Two sessions on one branch.** Expected: both token tasks on the pull request, each with its own cost.
- **Rebased and force-pushed.** The SHA from the session disappears. Expected: the commit marked rewritten, and the pull request link kept.
- **A short SHA that is ambiguous** within the repository. Expected: left unresolved, not guessed.
- **Closing an issue.** The pull request body says "Fixes #12" and targets the default branch. Expected: issue 12 linked `closing_reference`, and its status unchanged by the merge. The same body on a pull request to another branch gives a suggestion only.
- **A linked branch.** The session works on a branch created from issue 14. Expected: linked `linked_branch`.
- **A pull request from a fork.** Expected: linked by `branch` through the fork's remote.
- **Agent work never seen.** A commit carrying Claude Code's trailer arrives in a pull request no token task produced. Expected: counted as untracked agent work, linked to nothing.
- **A wrong produced link removed.** Two unrelated sessions reuse the branch `fix-tests`, so both token tasks link to its pull request by `branch`, and its checks mark both Tested. Dana removes the link from the second task. Expected: the second task loses the Tested evidence and its status falls back to what its own signals support; the first is unchanged; later checks on that pull request never reach the second task again.
- **Suspended, then restored.** An owner suspends the app, and the fake refuses grants with 403. Expected: `suspended`, no GitHub calls, the status row red. Once the suspension is lifted: polling catches up, and the evidence from the gap arrives.
- **The relay down for two hours.** Expected: syncing pauses when the token runs out, and model calls are unaffected. Once the relay is back, the evidence from the gap arrives once each.
- **A poisoned pull request title,** holding a NUL and a planted secret. Expected: stored masked, and the events behind it handled.

### Sandbox and credentials

The accounts this needs are listed with Jira's and monday.com's, under Prerequisites: accounts for development in `pms-integration.md`. In short:

- a GitHub organization owned by Ambiently for testing, on the Free plan, with two GitHub users;
- two public repositories in it, one with an environment named `production`;
- a development copy of the app (never the production app) installed on it;
- a second organization for installs from outside.

Credentials reach the live tests as `TEST_GITHUB_*`, and those tests run only when the variables are set. Organization webhook payloads are captured by hand through a tunnel when fixtures are refreshed; the weekly run covers the API.

## Open decisions

The questions a real organization can answer are in the table under Verification strategy, stage 1. These are left for a person to decide:

- [ ] Where does the relay run and on which domain, which signing service holds the app's key, and who at Ambiently owns the app and can use the key?
- [ ] Is a commit status on produced pull requests wanted at all, given that it asks every installation to approve write access?
- [ ] When, if ever, are GitHub Enterprise Server and Enterprise Cloud with data residency supported?

The proposals marked as such (the alert thresholds, the yearly key rotation, the backfill) are starting points to confirm once real traffic is seen.

## Sources

- GitHub Apps: [Managing private keys for GitHub Apps](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/managing-private-keys-for-github-apps), [Permissions required for GitHub Apps](https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps), [Generating an installation access token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app), [About the setup URL](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/about-the-setup-url)
- REST: [Rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api), [Best practices](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api), [Commits](https://docs.github.com/en/rest/commits/commits), [Pull requests](https://docs.github.com/en/rest/pulls/pulls)
- Webhooks: [Webhook events and payloads](https://docs.github.com/en/webhooks/webhook-events-and-payloads), [Handling failed webhook deliveries](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries)
- Issues: [Linking a pull request to an issue](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/linking-a-pull-request-to-an-issue), [GraphQL schema](https://docs.github.com/public/fpt/schema.docs.graphql) (`closingIssuesReferences`, `linkedBranches`, `createLinkedBranch`, `associatedPullRequests`, `externalIdentities`), [GraphQL reference: issues mutations](https://docs.github.com/graphql/reference/issues)
- Identity: [About identity and access management with SAML single sign-on](https://help.github.com/articles/about-identity-and-access-management-with-saml-single-sign-on)
- Claude Code attribution: [Settings](https://code.claude.com/docs/en/settings), [`includeCoAuthoredBy` replaced by `attribution` (issue)](https://claudeissues.com/issue/17849-docs-obsolete-documentation-for-includecoauthoredby-in-settings-table-deprecated)
