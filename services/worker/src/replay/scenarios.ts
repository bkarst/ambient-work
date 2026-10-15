// The spec's key scenarios (§ Users and key scenarios) as scripted sessions against the dev seed.
import type { CallRecord } from "../record";
import { bash, ClaudeCodeSim, CodexSim, edit, ocAborted, ocBash, ocEdit, ocRead, OpenCodeSim, read, sh, type OpenCodeWire } from "./sim";

const PAYMENTS = "/Users/dana/src/payments-api";
const STORE = "/Users/sam/src/storefront";

/** Scenario 1: auto-tracked task, all the way from first prompt to deploy. */
export function flakyLoginTest(): CallRecord[] {
  const s = new ClaudeCodeSim({ sessionId: "5f0c2a9e-1111-4c0a-9d6e-000000000001", litellmUserId: "user-dana", litellmTeamId: "team-payments", cwd: PAYMENTS });
  s.auxiliary()
    .prompt("The login test in tests/test_login.py is flaky on CI, it fails maybe one run in five. Find out why and fix it.")
    .agent("I'll look at the test and the session fixture.", [read("tests/test_login.py"), bash("git remote -v", "origin\tgit@github.com:acme/payments-api.git (fetch)\norigin\tgit@github.com:acme/payments-api.git (push)")])
    .subagent("agent-a1", "Find every place the session token expiry is computed.", [bash("rg -n 'expires_at' src", "src/auth/session.py:41: expires_at = now() + ttl")], "It is computed once, in src/auth/session.py:41.")
    .agent("The test compares against wall-clock time. I'll freeze the clock.", [bash("git checkout -b fix-flaky-login-test", "Switched to a new branch 'fix-flaky-login-test'"), edit("tests/test_login.py")])
    .agent("Running the one test first.", [bash("pytest tests/test_login.py -q", "3 passed in 0.41s")])
    .agent("Now the whole suite.", [bash("pytest -q", "212 passed in 18.20s")])
    .agent("The test froze time incorrectly before; it now uses a fixed clock and passes 50 runs in a row.")
    .wait(240)
    .prompt("Great. Commit it and open a PR.")
    .agent("", [bash('git add -A && git commit -m "Fix flaky login test by freezing the clock"', "[fix-flaky-login-test 3f9c2ab] Fix flaky login test by freezing the clock\n 1 file changed, 6 insertions(+), 3 deletions(-)")])
    .agent("", [bash("git push -u origin fix-flaky-login-test", "To github.com:acme/payments-api.git\n * [new branch]      fix-flaky-login-test -> fix-flaky-login-test")])
    .agent("", [bash('gh pr create --title "Fix flaky login test" --body "Freezes the clock."', "https://github.com/acme/payments-api/pull/481")])
    .agent("Opened https://github.com/acme/payments-api/pull/481.");
  return s.records;
}

/** Scenario 1, continued later in the same session: merge and deploy. */
export function flakyLoginDeploy(): CallRecord[] {
  const s = new ClaudeCodeSim({ sessionId: "5f0c2a9e-1111-4c0a-9d6e-000000000009", litellmUserId: "user-dana", litellmTeamId: "team-payments", cwd: PAYMENTS, branch: "fix-flaky-login-test" });
  s.prompt("The PR is approved. Merge it and deploy to production.")
    .agent("", [bash("gh pr merge 481 --squash", "✓ Squashed and merged pull request #481")])
    .agent("", [bash("./scripts/deploy.sh production", "Deployed payments-api@3f9c2ab to production")])
    .agent("Merged and deployed.");
  return s.records;
}

/** Scenario 2: a planned card (PAY-1 in the seed), started in Codex with its key in the prompt. */
export function plannedRateLimit(): CallRecord[] {
  const s = new CodexSim({ sessionId: "0199c1d2-2222-7abc-8def-000000000002", litellmUserId: "user-lee", litellmTeamId: "team-payments", cwd: PAYMENTS });
  s.prompt("PAY-1: Add rate limiting to upload API.\nAcceptance criteria:\n- Requests over the limit get a 429 with Retry-After\n- Limits are configurable per key")
    .agent("I'll start with the upload handler.", [sh("rg -n 'def upload' src", "src/api/upload.py:22:def upload(request):")])
    .agent("", [sh("cat > src/api/limiter.py <<'EOF'\nimport time\n\ndef check(key):\n    pass  # pytest is not run here\nEOF\nsed -i '' 's/return handle(request)/limiter.check(request.api_key); return handle(request)/' src/api/upload.py", "")])
    .agent("", [sh("pytest tests/api/test_upload.py -q", "..F.\n1 failed, 3 passed in 1.02s", true)])
    .agent("One test fails because Retry-After is missing; fixing that next.");
  return s.records;
}

/** A session that only asks a question: counts toward cost, hidden from the board. */
export function question(): CallRecord[] {
  const s = new ClaudeCodeSim({ sessionId: "5f0c2a9e-3333-4c0a-9d6e-000000000003", litellmUserId: "user-sam", litellmTeamId: "team-web", cwd: STORE });
  s.prompt("How does the cart total get rounded? I see two different helpers.")
    .agent("Let me look.", [bash("rg -n 'round' src/cart", "src/cart/total.ts:12: export const roundCents = …"), read("src/cart/total.ts")])
    .agent("Only roundCents is used for totals; the other helper is for display.");
  return s.records;
}

/** Work that is edited and only partly tested: stays In progress with a "partial tests" badge. */
export function orderHistory(): CallRecord[] {
  const s = new ClaudeCodeSim({ sessionId: "5f0c2a9e-4444-4c0a-9d6e-000000000004", litellmUserId: "user-sam", litellmTeamId: "team-web", cwd: STORE, branch: "order-history" });
  s.prompt("Add an empty state to the order history list when the customer has no orders.")
    .agent("", [read("src/account/OrderHistory.tsx"), edit("src/account/OrderHistory.tsx")])
    .agent("", [bash("pnpm vitest run src/account/OrderHistory.test.tsx", " ✓ src/account/OrderHistory.test.tsx (4 tests)\n Test Files  1 passed (1)")])
    .agent("Added the empty state and a test for it.");
  return s.records;
}

/** An OpenCode session: a child session as subagent, and test and commit evidence read from output alone. */
export function webhookRetry(wire: OpenCodeWire = "responses"): CallRecord[] {
  const s = new OpenCodeSim({ sessionId: "ses_eeee82e00ffePDzAk6IB000006", litellmUserId: "user-lee", litellmTeamId: "team-payments", cwd: PAYMENTS, wire });
  s.prompt("The webhook sender gives up after one failed delivery. Add a retry with backoff and cover it with a test.")
    .agent("Looking at the sender first.", [ocRead(`${PAYMENTS}/src/webhooks/sender.py`), ocBash("git remote -v", "origin\tgit@github.com:acme/payments-api.git (fetch)\norigin\tgit@github.com:acme/payments-api.git (push)\n")])
    .auxiliary()
    .subagent("ses_eeee6995bffe72pJTRt0000007", "List every caller of send_webhook() with file and line. Research only.", [ocBash("rg -n 'send_webhook\\(' src", "src/billing/events.py:88:    send_webhook(event)\n")], "One caller: src/billing/events.py:88.")
    .agent("", [ocBash("git checkout -b webhook-retry", "Switched to a new branch 'webhook-retry'\n")])
    .agent("Adding the retry loop and a test for it.", [ocEdit(`${PAYMENTS}/src/webhooks/sender.py`), ocEdit(`${PAYMENTS}/tests/test_sender.py`)])
    .agent("", [ocBash("python3 -m pytest -q 2>&1 || true", "..F.\n1 failed, 3 passed in 0.81s\n")])
    .agent("The backoff cap was off by one.", [ocEdit(`${PAYMENTS}/src/webhooks/sender.py`)])
    .agent("", [ocBash("python3 -m pytest -q", "....\n4 passed in 0.79s\n")])
    .agent("", [ocBash('git add -A && git commit -m "Retry webhook delivery with backoff"', "[webhook-retry 8c1d2e4] Retry webhook delivery with backoff\n 2 files changed, 31 insertions(+), 4 deletions(-)\n")])
    .agent("Webhook delivery now retries three times with backoff; the suite passes and the change is committed on webhook-retry.");
  return s.records;
}

const OC_DEMO = "/Users/lee/src/oc-demo";

/**
 * An OpenCode 1.18.35 session through Ambiently's plugin, after the ones captured on Oct 6, 2026, one per wire format:
 * the plugin reports the branch, the repository and each command's exit code, which the conversation
 * never shows. Two prompts, a compaction, a third prompt, a prompt interrupted mid-command, and a
 * prompt the upstream rejected. Pass `plugin: false` for the same session without the plugin.
 */
export function averageFix(o: { plugin?: boolean; wire?: OpenCodeWire } = {}): CallRecord[] {
  const s = new OpenCodeSim({
    sessionId: "ses_eeb9c4e29ffekdlC1uqJ000008", litellmUserId: "user-lee", litellmTeamId: "team-payments", cwd: OC_DEMO, version: "1.18.35", wire: o.wire,
    ...(o.plugin === false ? {} : { plugin: { repo: "acme/oc-demo" } }),
  });
  s.prompt("The test fails. Run it with: python3 -m unittest -q   Then fix stats.py so it passes, run the test again, create a branch named fix-average with git, and commit the fix.")
    .agent("", [ocRead(`${OC_DEMO}/stats.py`), ocRead(`${OC_DEMO}/test_stats.py`)])
    .agent("", [ocBash("python3 -m unittest -q test_stats.py", "F\n======================================================================\nFAIL: test_average (test_stats.TestStats.test_average)\n----------------------------------------------------------------------\nAssertionError: 3.0 != 4\n\nFAILED (failures=1)\n", { exit: 1 })])
    .agent("The divisor is off by one.", [ocEdit(`${OC_DEMO}/stats.py`)])
    .agent("", [ocBash("python3 -m unittest -q test_stats.py", "----------------------------------------------------------------------\nRan 1 test in 0.000s\n\nOK\n", { exit: 0 })])
    .agent("The test passes now.")
    .prompt("Now add a function median(values) to stats.py with a test for it in test_stats.py, run the tests, and commit.")
    .agent("", [ocEdit(`${OC_DEMO}/stats.py`), ocEdit(`${OC_DEMO}/test_stats.py`)])
    // With stderr thrown away, unittest prints nothing either way: only the exit code tells.
    .agent("", [ocBash("python3 -m unittest -q 2>/dev/null", "(no output)", { exit: 1 })])
    .agent("The median of an even count was wrong.", [ocEdit(`${OC_DEMO}/stats.py`)])
    .agent("", [ocBash("python3 -m unittest -q 2>/dev/null", "(no output)", { exit: 0 })])
    .agent("", [ocBash("git checkout -b fix-average", "Switched to a new branch 'fix-average'\n", { exit: 0 })])
    .onBranch("fix-average")
    .agent("", [ocBash('git add stats.py test_stats.py && git commit -m "Fix average; add median"', "[fix-average c20feea] Fix average; add median\n 2 files changed, 9 insertions(+), 1 deletion(-)\n", { exit: 0 })])
    .agent("Done. The fix is committed on the `fix-average` branch.")
    .compact("## Objective\nFix stats.py, add median() with a test, commit on fix-average.\n## Done\nBoth committed; tests pass.", 4)
    .prompt("Run the tests once more and tell me how many passed.")
    .agent("", [ocBash("python3 -m unittest -q", "----------------------------------------------------------------------\nRan 2 tests in 0.000s\n\nOK\n", { exit: 0 })])
    .agent("All 2 tests passed.")
    .prompt("Run this shell command exactly: sleep 40 && echo finished   Then reply with the word done.")
    .agent("", [ocAborted("sleep 40 && echo finished")])
    .rejected("Say hello.", "ambient/no-such-model", 'litellm.BadRequestError: OpenrouterException - {"error":{"message":"ambient/no-such-model is not a valid model ID","code":400}}');
  return s.records;
}

/** A key that maps to no user: lands in the Unattributed queue, never on a board. */
export function unattributed(): CallRecord[] {
  const s = new ClaudeCodeSim({ sessionId: "5f0c2a9e-5555-4c0a-9d6e-000000000005", litellmUserId: null, litellmTeamId: null, cwd: "/home/ci/job" });
  s.prompt("Bump the lockfile.").agent("", [bash("pnpm install", "Done in 4s")]).agent("Done.");
  return s.records;
}

/**
 * A plan user on the org's enrollment token, whom nobody has added: the calls report a provider
 * account and no person. They wait in the Unattributed queue until the install command, or an
 * admin, says whose the account is.
 */
export function planUser(): CallRecord[] {
  const s = new ClaudeCodeSim({ sessionId: "5f0c2a9e-6666-4c0a-9d6e-000000000006", litellmUserId: "ambient-work-enrollment", litellmTeamId: null, cwd: "/Users/bo/src/ledger" });
  s.prompt("Add a currency field to the ledger export.")
    .agent("", [bash("git remote -v", "origin\tgit@github.com:acme/ledger.git (fetch)\norigin\tgit@github.com:acme/ledger.git (push)"), edit("export.py")])
    .agent("", [bash("pytest -q", "41 passed in 2.10s")])
    .agent("Added the field and its test.");
  return s.records;
}

/**
 * A branch named after a Jira issue whose key an Ambiently task also has (spec/pms-integration.md
 * § Scenarios to add). With Jira project PAY connected, PAY-1 is Jira's: a new automatic task opens
 * and the planned card PAY-1 is untouched. With nothing connected the branch links to PAY-1, as any
 * key does.
 */
export function jiraKeyCollision(): CallRecord[] {
  const s = new ClaudeCodeSim({ sessionId: "5f0c2a9e-7777-4c0a-9d6e-000000000007", litellmUserId: "user-dana", litellmTeamId: "team-payments", cwd: PAYMENTS, branch: "pay-1-fix-receipt-rounding" });
  s.prompt("Receipts round half-cents down. Fix the rounding in src/billing/receipt.py so totals match the invoice, then run the billing tests.")
    .agent("", [read("src/billing/receipt.py"), edit("src/billing/receipt.py")])
    .agent("", [bash("pytest tests/billing -q", "18 passed in 1.30s")])
    .agent("Receipts now round half up, as invoices do, and the billing tests pass.");
  return s.records;
}

export const SCENARIOS = { flakyLoginTest, flakyLoginDeploy, plannedRateLimit, question, orderHistory, webhookRetry, averageFix, unattributed, planUser, jiraKeyCollision };
export type ScenarioName = keyof typeof SCENARIOS;
