# Publishing Ambiently's source: what is left

Checked on Nov 9, 2026 against the working tree, the git history (14 commits) and the GitHub
repository, which is private. Each item says where the problem is. The sections are in order:
section 1 has to be finished before the repository is public, sections 2 to 4 make the project good
to use and to contribute to, and section 5 is the launch.

**The license decision:** Ambiently will be free to use for companies with less than US $100M in
revenue. A license that restricts who may use the code fails the Open Source Definition, so this is
*source-available* (the "fair source" kind), not open source. The README, the announcement and the
repository's topics should say so, and should not use the words "open source".

## 1. Before the repository goes public

### Rights and license

- [ ] **Confirm the code is yours to release.** Every commit is authored with a company email
  address, not a personal one. If the company or a client owns the work, get the release approved
  in writing, and decide who the copyright holder is.
- [ ] **Add the license: the Business Source License 1.1 (SPDX `BUSL-1.1`), with an Additional Use
  Grant for companies under $100M in revenue.** There is no LICENSE file today, and no `license`
  field in the four `package.json` files or `router/pyproject.toml`.

  BUSL is a fixed license text with five parameters filled in at the top. It is the established
  way to do this: MariaDB wrote it, and CockroachDB, Sentry and HashiCorp have used it. A
  self-written license would leave lawyers at every adopting company to work out what it means.

  Under BUSL, anyone may copy, modify and use the code for anything but production: evaluation,
  development and testing are free for everyone. Production use is allowed only as the Additional
  Use Grant says. Everyone else needs a commercial license from you.

  The five parameters:
  - **Licensor:** you or the company. Settle this with the item above.
  - **Licensed Work:** "Ambiently", with the copyright year and holder.
  - **Additional Use Grant:** the revenue rule. Draft below.
  - **Change Date:** BUSL requires each version to become available under the Change License no
    later than four years after it is first published. Most projects use "the fourth anniversary of
    the first public release of each version". This is the one condition BUSL imposes. If you
    never want versions to convert, BUSL is not usable, and you need a custom license drafted by a
    lawyer.
  - **Change License:** Apache-2.0, the usual choice. It must be compatible with GPL 2.0 or later.

  Draft Additional Use Grant, for a lawyer to review:

  > You may make production use of the Licensed Work if your organization, together with its
  > affiliates (any entity that controls, is controlled by, or is under common control with it),
  > had total revenue of less than US $100,000,000 in its most recently completed fiscal year. If
  > that revenue reaches US $100,000,000, this grant continues for 90 days, after which production
  > use requires a commercial license from the Licensor. This grant does not permit offering the
  > Licensed Work to third parties as a hosted or managed service.

  Decide each of these before the text is final:
  - **Affiliates:** whether a parent company's revenue counts. Without it, a large company could
    run the product through a small subsidiary.
  - **Hosted service:** whether a small company may host Ambiently for others. Without the last
    sentence, a small company could run it as a service for large ones, who would then never need
    a license.
  - **Other organizations:** nonprofits, universities and government, which can have large
    budgets. Either test them on the same revenue rule, or exempt them.
  - **Funding:** whether a startup that has raised a lot, but has little revenue, is still free.
    The draft says yes.
  - **Grace period:** the length of the grace period after crossing the threshold.

  Then add `LICENSE` (the BUSL 1.1 text with the parameters filled in) and `"license": "BUSL-1.1"`
  in each `package.json` and in `router/pyproject.toml`.
- [ ] **Have a lawyer review it**, together with the commercial license that companies over the
  threshold will sign. Prepare its terms and a way to reach you about it (a page or an email
  address) before launch, because the first large company that wants to use it will ask.
- [ ] **Require a CLA from contributors.** Selling commercial licenses to large companies means
  you need the right to license contributors' code that way as well. A DCO sign-off does not give
  you that. Use a standard CLA, such as one modeled on Apache's Individual CLA, checked on every
  pull request by a bot such as CLA Assistant. Say this in CONTRIBUTING.md. Expect fewer outside
  contributions than an open source project would get.
- [ ] **Check the third-party licenses.**
  - `litellm[proxy]` pulls in `litellm-enterprise` (`router/uv.lock:1783`), whose license is
    proprietary (`LicenseRef-Proprietary`). The router image (`router/Dockerfile`) installs it.
    Check LiteLLM's terms before publishing that image, or build the image without it if the proxy
    runs without it. The callback does not import it.
  - The dashboard's production dependencies are 53 MIT, 32 Apache-2.0, 5 ISC, 1 BSD-3-Clause and
    1 0BSD packages. There are also three outliers: sharp's libvips binary (LGPL-3.0, through Next),
    caniuse-lite (CC-BY-4.0) and postgres (Unlicense). All of them are fine to depend on. If you
    publish images, ship a `THIRD_PARTY_NOTICES` file generated from `pnpm licenses list --prod`
    and the uv lock.

### Secrets and personal data

- [x] **The proxy accepted hard-coded keys in every mode.** Done Nov 9, 2026. The `sk-dev-*` keys in
  `router/dev_auth.py` are public once the source is, and the proxy accepted them wherever it ran, the
  Compose stack included, with the org's provider API keys behind it.
  - They are now accepted only with `AMBIENT_DEV_KEYS=1`, which `router/dev-proxy.sh`, the stub
    Compose stack and `deploy/compat-opencode.sh` set.
  - Without it, the proxy accepts the deployment's own enrollment token and system key and personal
    router keys, and will not start without `AMBIENT_SYSTEM_KEY`. Compose generates one.
  - The dev proxy listens on 127.0.0.1 unless `AMBIENT_PROXY_HOST` says otherwise.

  Checked against a real LiteLLM start: with no key and no setting it exits, and with its own key it
  refuses `sk-dev-enroll`.
- [x] **Remove personal identifiers from the tree.** Done Nov 9, 2026. Each one was replaced with a
  made-up value, the same value everywhere it appeared:
  - The ngrok domain, in the service tests.
  - The home directory, in the worker's adapter tests.
  - The Jira site and Atlassian organization names, in the two integration specs.
  - The author byline on the product spec.
  - Two real Atlassian account IDs, inside `self` URLs in the three Jira fixtures.
  - The monday.com test board, item and webhook subscription IDs, in the webhook fixture and the
    budget and monday adapter tests.

  All tests pass. The values are still in the git history; see the history item below.
- [ ] **Re-read the seven files in `services/worker/test/fixtures/` by hand.** Scans found no other
  personal details. What remains are random IDs that identify no person: Jira's internal entity
  IDs, and the Claude Code hook fixture's session and prompt IDs. A scan is not proof, though.
- [ ] **Delete `checkpoint.sh`.** It commits everything as "checkpoint" and pushes it.
- [ ] **Decide what to do with the history.** It has 14 commits: "first commit" and 13 called
  "checkpoint", all under the company address. A pattern scan of every line ever added found no API
  keys, tokens or private keys, and no `.env` or `var/` was ever committed. A pattern scan is not a
  secret scanner, though.

  Recommended: publish a fresh repository with one initial commit, under the identity you choose,
  after running [gitleaks](https://github.com/gitleaks/gitleaks) or trufflehog over the tree. If
  you keep the history instead, scan all of it and rewrite the author on every commit.
- [ ] **Turn on GitHub secret scanning and push protection** before the first public push.

### It has to work for a stranger

- [ ] **Make CI green.** Fixed in the working tree on Nov 9, 2026, but not yet run: confirm it on the
  next push. The Compose job has failed on every run since the first, on Oct 6, 2026, so the stack
  has never started past its storage. The fixes:
  - The storage health check probed `nc -z localhost 8333` and never passed, though SeaweedFS was up.
    It now asks SeaweedFS's own `/healthz` with `curl`, as SeaweedFS's compose files do.
  - SeaweedFS is pinned to 4.53, which the failed runs started, with its telemetry off. Postgres
    (15.19), Redis (7.4.12), Prometheus (v3.16.0, in CI too) and the `uv` build image (0.13.7) are
    pinned too.
  - `deploy/smoke.sh` ran `pnpm kill-switch` through `compose exec`, which skips the entrypoint
    that loads the generated secrets, so the command had no database address. It, and the
    README's Compose kill-switch line, now go through `deploy/with-secrets.sh`.

  The steps after the storage container have never run, so the next push may still find something.
  The other two jobs pass.
- [ ] **Pick a summarizer model anyone can use.** The default is `muse-spark-1.3-contributor`, which
  needs `MUSE_API_KEY` (`services/worker/src/config.ts:91`, `.env.example:49`,
  `compose.yaml:168`). Most self-hosters cannot get that model. Either leave summaries off until a
  model is named, or default to one any deployment can reach through the proxy, and document the
  choice.
- [x] **Sign-in.** Done Nov 9, 2026, as an explicit pre-release. There is no sign-in outside
  `next dev` (`apps/web/src/lib/viewer.ts`), and whoever opens a new dashboard first becomes its owner.
  - The README opens with a warning.
  - Every page of a development dashboard says so (`components/dev-sign-in-notice.tsx`), as a
    warning when the page was reached by any address but this machine's.
  - `pnpm dev:web` listens on 127.0.0.1, where it listened on every interface before. The webhook
    tunnel forwards to 127.0.0.1:4100. Compose already published its ports on 127.0.0.1.

  Real sign-in is still spec step 11 (OIDC, plus email magic links for small teams). Build it before
  anyone is told to put the dashboard on a network.

## 2. Documentation for people who are not you

- [ ] **Rewrite the README for a first-time visitor.** Today it opens with development setup on a
  Mac. A better order:
  - What the tool is and who it is for, with a screenshot or GIF of the board.
  - How mature it is.
  - A quickstart that needs no accounts: Compose with the stub provider, then `deploy/smoke.sh`.
  - The supported harnesses and the releases verified (`VERIFIED_VERSIONS`).
  - How it works: the data flow from `AGENTS.md`, drawn as a diagram.
  - Known limitations, and links to the other docs.
  - Who may use it free, in two sentences: free for any company under US $100M in revenue, free
    for everyone to try and develop with, and a commercial license above that. Link a short
    licensing FAQ covering how revenue is counted, affiliates, hosting, what happens on crossing
    the threshold, and when each version converts to Apache-2.0.

  Add CI and license badges. Development setup moves to CONTRIBUTING.md.
- [ ] **CONTRIBUTING.md.**
  - Development setup that does not assume Homebrew (see the dependencies-only Compose file in
    section 4).
  - How to run each of the five test suites (listed in `AGENTS.md` under Commands).
  - A human-length version of "Rules that are easy to break" in `AGENTS.md`.
  - How to capture a new harness release and scrub it before committing it.
  - What a pull request needs.

  `AGENTS.md` stays as it is, for contributors who work with coding agents.
- [ ] **A self-hosting guide** (`docs/self-hosting.md`). It should cover:
  - Running the stack with Compose.
  - The secrets it generates, and backing up the payload master key.
  - Registering your own Jira and monday.com OAuth apps. Today `README.md:120`, `.env.example:35`
    and `AGENTS.md:69` call them "Ambiently's OAuth apps", as if a vendor ran them.
  - Reaching the router from developer machines over TLS.
  - The webhook tunnel.
  - Upgrades and migrations, backups, metrics and alerts, and the kill switch.
- [ ] **A privacy and data-handling page.** It should say:
  - What is captured: prompts, replies, tool output, code.
  - Where it is stored and how it is encrypted.
  - How long each kind of data is kept (retention by data class).
  - What redaction masks, and what the kill switch stops.
  - What the install command changes on a developer's machine.

  Operators need this to tell the people whose work is recorded. Spec step 29 already asks for "a
  plain statement of what is captured".
- [ ] **Provider terms.** The default mode forwards each developer's Claude or ChatGPT plan sign-in
  through the proxy. The README should tell people to check that their plan's terms allow this.
  Consider having that reviewed before making it the default.
- [ ] **Decide what to do with the specs.**
  - `spec/ambiently-spec.md` is an internal product plan: "internal alpha", "partner beta", "GA",
    billing, a hosted offering (lines 133-147 and 954-962). Its implementation status was checked on
    Oct 6 and is out of date; for example, it says no container has been built (line 30).
  - Keep the design sections as design docs, and update the status. Move "Remaining work, in order"
    to a `ROADMAP.md` and to GitHub issues.
  - `spec/integrations-implementation-plan.md` is a working plan: turn it into issues, or archive it.
  - Code comments cite spec sections, so keep the section names, or update the comments with them.
- [ ] **Say which platforms are supported.** `pnpm service` and the menu bar item are macOS only.
  Compose is the path on Linux. The install command runs on Windows without its file locking
  (`installer/connect.py:789`).
- [ ] **Say what phones home.** Ambiently's own code calls only the model providers, Jira and
  monday.com that a deployment configures. Two dependencies have telemetry of their own:
  - SeaweedFS's master reports cluster statistics by default; Compose now turns that off.
  - Next.js sends anonymous usage data from `next dev` and `next build` unless
    `NEXT_TELEMETRY_DISABLED=1`. The Docker image sets that, but `pnpm dev:web` does not.

## 3. Repository hygiene and automation

- [ ] **Community files.**
  - `CODE_OF_CONDUCT.md` (Contributor Covenant 2.1).
  - `SECURITY.md`, using GitHub's private vulnerability reporting. In scope: the proxy's auth hook
    and key handling, redaction, the install command and hook forwarder, and payload encryption.
  - Issue templates: bug, "a harness release changed its format", feature request.
  - A pull request template: tests added, both sides of the call record changed together,
    redaction vectors added, captures scrubbed.
  - `CODEOWNERS`, and GitHub Discussions turned on for questions.
- [ ] **Versioning and releases.** The packages are at 0.0.0 and 0.1.0, with no tags.
  - Adopt SemVer from 0.1.0, and keep a `CHANGELOG.md`. Under BUSL, each version's Change Date
    counts from its own release, so the changelog should record each release's date.
  - On each tag, a release workflow builds the three images and pushes them to GHCR, multi-arch,
    with an SBOM and the label `org.opencontainers.image.licenses=BUSL-1.1`.
  - `compose.yaml` uses the published images, so self-hosters do not have to build them.
- [ ] **Linting and formatting.** Only the dashboard is linted.
  - Add Prettier or Biome for TypeScript, ruff (lint and format) for `router/`, `installer/` and
    `deploy/`, and an `.editorconfig`.
  - Run all of them in CI.
  - Make the single reformatting commit before going public, so `git blame` stays useful afterwards.
- [ ] **Pin the toolchain.** Add `engines` to `package.json` (Node 22), plus `.nvmrc` and
  `.python-version`. Python is 3.11 or later for the router, and 3.8 for the install command and
  `deploy/ambiently`.
- [ ] **Dependency updates and scanning.**
  - Dependabot or Renovate for npm, uv, GitHub Actions and Docker images.
  - CodeQL for TypeScript and Python.
  - Branch protection on `main` that requires CI to pass.
  - Optionally, pin actions to commit SHAs.
- [ ] **Workflows on a public repository.** `live.yml` runs against your Jira and monday.com test
  accounts through repository secrets. It runs only on a schedule or by hand, never on pull
  requests, which is right; say in CONTRIBUTING.md that it is maintainer-only. CI uses no secrets,
  so pull requests from forks can pass it. Keep it that way.
- [ ] **Package metadata.** Add `description`, `repository`, `homepage` and `"license": "BUSL-1.1"`
  to the `package.json` files and to `router/pyproject.toml`. Keep `"private": true`, since nothing
  is published to npm.

## 4. Changes that make it easier to adopt and contribute

- [ ] **Rename `router/dev_auth.py`** to `auth.py` once the development keys are gated. Compose and
  `config.subscription.yaml` use it as the real auth hook, so the name misleads.
- [ ] **Settle the old name now.** Installed copies and stored data still use the Ambient Work
  names (see "Names that something else matches on" in `AGENTS.md`), and so does the GitHub
  repository, `ambient-work`. Before anyone outside has installed it is the cheapest time to rename
  them with a migration. Otherwise, decide to keep them for good.
- [ ] **Check the name "Ambiently."** Look for trademark conflicts, a domain, a GitHub organization,
  and the `@ambiently` npm scope, in case packages are ever published.
- [ ] **A Compose file for the dependencies only** (for example `compose.dev.yaml`): Postgres,
  Redis and an S3 server, with the test database created on start. Then contributors on any
  platform can run the tests without Homebrew. A devcontainer is optional on top of it.
- [ ] **A capture scrubber.** A script that rewrites a captured session before it becomes a fixture:
  paths, user names, account IDs, emails, repository names, organization IDs. Harness wire formats
  drift, and outside contributors will be the ones capturing new releases. They need a safe way to
  submit captures.

## 5. Launch

- [ ] Make the repository public (or push the fresh one), with a description, topics and a social
  preview image.
- [ ] Tag v0.1.0, with release notes and published images.
- [ ] Record a short demo in stub mode: an agent session becoming a card that moves across the board.
- [ ] Open good first issues from the roadmap. Spec steps 17 (corrections on the board), 23 (the
  rest of the dashboard) and 24 (the rest of the REST API) can each be split into small pieces.
- [ ] Announce it as source-available: free under $100M in revenue, with each version converting to
  Apache-2.0 after four years. Avoid the words "open source" in the announcement and in the
  repository's topics. People who care about the distinction will point it out publicly, and
  calling it what it is avoids that argument.
