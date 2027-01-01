// Payments: a Python API that charges cards, issues refunds and pays merchants out. The team shows
// prompts to everyone on it, so its cards show the whole conversation.
import { ago, branch, commit, day, edit, fails, merge, pr, push, read, run, step, type Story } from "../story";

export const PAYMENTS: Story[] = [
  // -- planned ---------------------------------------------------------------------------------------
  {
    id: "partial-refunds",
    plan: {
      by: "dana", at: day(6, "11:15"), team: "PAY", owner: "dana", priority: "P1", due: 5, repo: "payments-api",
      title: "Support partial refunds in the admin API",
      description: "Support staff can only refund a whole charge, so they refund everything and ask the customer to pay again. Let them refund part of it, more than once, up to what was paid.",
      criteria: ["A refund can name an amount and a reason", "Several partial refunds cannot add up to more than the charge", "The invoice shows each refund on its own line"],
    },
  },
  {
    id: "late-payout-alert",
    plan: {
      by: "lee", at: day(4, "16:20"), team: "PAY", priority: "P2", repo: "payments-api",
      title: "Alert when a payout batch is over an hour late",
      description: "Last month a batch sat unsent overnight and a merchant told us before we noticed.",
      criteria: ["The on-call person is paged once per late batch", "The alert names the batch and how late it is"],
    },
  },
  {
    id: "archive-webhooks",
    plan: { by: "lee", at: day(3, "09:55"), team: "PAY", owner: "lee", priority: "P3", repo: "payments-api", title: "Archive webhook events older than 90 days", description: "The table is 60% of the database and nobody reads the old rows." },
  },
  {
    id: "signing-certificate",
    plan: {
      by: "dana", at: day(10, "13:05"), team: "PAY", owner: "dana", priority: "P0", due: -2, repo: "payments-api",
      title: "Replace the card network signing certificate",
      description: "The current certificate expires at the end of the month. The new one has arrived and needs to go live alongside the old one before the switch.",
      criteria: ["Both certificates are accepted during the changeover", "The old one is removed after the switch", "The steps are written down for next year"],
    },
  },

  // -- in progress -----------------------------------------------------------------------------------
  {
    // Found, half fixed, and the new test still fails.
    id: "double-refund",
    sessions: [
      {
        by: "dana", agent: "claude", repo: "payments-api", at: day(1, "10:12"),
        turns: [
          {
            prompt: "Two customers got refunded twice yesterday. Both refunds hit a gateway timeout first. Can you find out how that happened before we change anything?",
            digging: 9,
            steps: [
              step("I'll start with the refund handler and the gateway client.", read("src/api/refunds.py"), read("src/gateway/client.py")),
              step("The client retries on a timeout. I want to see whether the retry is recognisable to the gateway.", run("rg -n 'retry|idempotency' src/gateway", "src/gateway/client.py:58:    @retry(times=2, on=GatewayTimeout)\nsrc/gateway/client.py:91:    headers[\"Idempotency-Key\"] = charge.key")),
            ],
            subagent: { ask: "List every place a refund can be started, with file and line. Research only.", finds: [run("rg -n 'create_refund\\(' src", "src/api/refunds.py:44:    refund = create_refund(charge, amount)\nsrc/jobs/disputes.py:71:    create_refund(charge, charge.amount)")], report: "Two places: the admin endpoint (src/api/refunds.py:44) and the dispute job (src/jobs/disputes.py:71)." },
            reply: "Charges send an idempotency key but refunds do not. When the first refund request times out, the client sends it again, and the gateway treats it as a second refund. Both the admin endpoint and the dispute job can trigger it.",
            summary: { title: "Find out why refunds were doubled", description: "Two customers were refunded twice after a gateway timeout. Refund requests carry no idempotency key, so the client's automatic retry counts as a second refund. The cause is found; nothing has been changed yet.", keywords: ["refunds", "gateway timeout", "idempotency key"] },
          },
          {
            after: 14,
            prompt: "Makes sense. Send a key for refunds too, and make sure the same refund always gets the same key even if the process restarts in between. Write a failing test first.",
            digging: 3,
            steps: [
              step("Test first: a timeout followed by a retry must produce one refund.", branch("fix-double-refund"), edit("tests/api/test_refunds.py")),
              step("", fails("pytest tests/api/test_refunds.py -q", "...F\nE   AssertionError: expected 1 refund, gateway recorded 2\n1 failed, 3 passed in 1.12s")),
              step("It fails for the right reason. Now the key, derived from the refund row so it survives a restart.", edit("src/api/refunds.py"), edit("src/gateway/client.py"), edit("src/models/refund.py")),
              step("", fails("pytest -q", "........................F.......\nE   KeyError: 'Idempotency-Key' (tests/jobs/test_disputes.py::test_full_refund)\n1 failed, 231 passed in 19.40s")),
            ],
            reply: "The double refund is fixed for the admin endpoint and its test passes. One test still fails: the dispute job builds its refund without saving it first, so there is no row to take a key from. I'd save the refund before calling the gateway there as well. Want me to go ahead?",
            summary: { title: "Fix double refunds after a gateway timeout", description: "Refunds now send an idempotency key taken from the saved refund, so a retry after a timeout is no longer a second refund. The admin endpoint is fixed and tested. The dispute job still fails its test because it calls the gateway before saving the refund.", keywords: ["refunds", "idempotency key", "gateway timeout", "disputes"] },
          },
        ],
      },
    ],
  },
  {
    // Passing, but only on the one test file: a partial run.
    id: "invoice-sequence",
    sessions: [
      {
        by: "lee", agent: "codex", repo: "payments-api", at: day(2, "13:40"),
        turns: [
          {
            prompt: "Invoice numbers come from max(number)+1, which breaks when two invoices are created at once. Move it to a database sequence. Finance needs the numbers to keep going up from where they are now.",
            digging: 4,
            steps: [
              step("I'll look at where the number is assigned.", branch("invoice-sequence"), read("src/billing/invoice.py"), run("rg -n 'max\\(.*number' src", "src/billing/invoice.py:33:    number = (session.query(func.max(Invoice.number)).scalar() or 0) + 1")),
              step("A migration creates the sequence and starts it after the highest existing number.", edit("migrations/0042_invoice_sequence.py"), edit("src/billing/invoice.py")),
              step("", run("pytest tests/billing/test_invoice.py -q", "9 passed in 0.74s")),
            ],
            reply: "New invoices take their number from a sequence that starts after the highest one in the table. The invoice tests pass; I have not run the rest of the suite. One thing to check with finance: a sequence leaves a gap when an invoice is rolled back.",
            summary: { title: "Number invoices from a database sequence", description: "Invoice numbers now come from a database sequence instead of the highest number plus one, so two invoices created together cannot clash. A migration starts it after the current highest number. The invoice tests pass; the full suite has not been run, and finance should confirm that gaps are acceptable.", keywords: ["invoice numbers", "sequence", "migration"] },
          },
        ],
      },
    ],
  },
  {
    // Minutes old: no summary yet, so the card still shows the first line someone typed.
    id: "settlement-report",
    sessions: [
      {
        by: "dana", agent: "claude", repo: "payments-api", at: ago(11),
        turns: [
          {
            prompt: "can you look at why last night's settlement report has no EUR rows",
            steps: [
              step("I'll find the report job and its query.", run("rg -ln 'settlement' src", "src/jobs/settlement_report.py\nsrc/models/settlement.py")),
              step("", read("src/jobs/settlement_report.py"), read("src/models/settlement.py")),
              step("The query filters on the bank's cut-off. Trying the boundary in the test.", edit("tests/jobs/test_settlement_report.py")),
            ],
            reply: "I think it is the cut-off time: EUR settles at 17:00 in Frankfurt, and the report compares that against UTC midnight. I've added a test that shows it. Shall I fix the comparison, or do you want to check last night's rows first?",
          },
        ],
      },
    ],
  },
  {
    // Planned by Dana, built by Lee and Dana. The title is hers, so the summarizer's new one waits as a suggestion.
    id: "payout-keys",
    plan: {
      by: "dana", at: day(8, "10:05"), team: "PAY", owner: "dana", priority: "P1", due: 2, repo: "payments-api",
      title: "Add idempotency keys to payout creation",
      description: "A merchant's system sent the same payout twice when its connection dropped. Accept a key from the caller and return the first result when it is repeated.",
      criteria: ["The same key returns the first payout instead of a second one", "Keys expire after 24 hours", "The API docs explain when to send one"],
    },
    sessions: [
      {
        by: "lee", agent: "opencode", repo: "payments-api", at: day(5, "09:30"),
        turns: [
          {
            prompt: "{key:payout-keys}: start on this one. Store the key with a hash of the request body so we can tell a repeat from a reused key.",
            digging: 5,
            steps: [
              step("Reading the payout endpoint and its model.", branch("payout-idempotency"), read("src/api/payouts.py"), read("src/models/payout.py")),
              step("A table for keys, unique per merchant, holding the body's hash and the first response.", edit("migrations/0043_idempotency_keys.py"), edit("src/models/idempotency.py"), edit("src/api/payouts.py")),
              step("", edit("tests/api/test_payouts.py"), run("pytest -q", "236 passed in 19.02s")),
              step("", commit("Accept an idempotency key when creating a payout", 4)),
            ],
            reply: "Repeating a payout with the same key and body returns the first payout. The same key with a different body gets a 409. Keys are stored per merchant, so two merchants can use the same one.",
            summary: { title: "Add idempotency keys to payout creation", description: "Creating a payout accepts an idempotency key, stored per merchant with a hash of the request. A repeat returns the first payout; the same key with a different body is refused. The suite passes. Keys do not expire yet and the docs are still to write.", keywords: ["payouts", "idempotency key"] },
            then: [{ by: "lee", do: "tick", criterion: 0, after: 9 }],
          },
        ],
      },
      {
        by: "dana", agent: "claude", repo: "payments-api", branch: "payout-idempotency", at: day(1, "15:25"),
        turns: [
          {
            prompt: "Picking up {key:payout-keys} from Lee. The refund endpoint has the same problem, so let's use the same table there, then add the 24 hour expiry.",
            digging: 4,
            steps: [
              step("The table is not specific to payouts, so refunds can use it as it is.", read("src/models/idempotency.py"), read("src/api/refunds.py")),
              step("", edit("src/api/refunds.py"), edit("src/api/idempotency.py"), edit("src/api/payouts.py")),
              step("Expiry next: a nightly job that deletes keys older than a day.", edit("src/jobs/expire_keys.py"), edit("tests/jobs/test_expire_keys.py")),
              step("", run("pytest tests/jobs/test_expire_keys.py tests/api -q", "58 passed in 6.31s")),
            ],
            reply: "Both endpoints now share one check, and keys are deleted after 24 hours. The API and job tests pass. The docs are the only criterion left.",
            summary: { title: "Add idempotency keys to payouts and refunds", description: "Payouts and refunds both accept an idempotency key and return the first result when it is repeated. They share one table and one check, and a nightly job deletes keys after 24 hours. The tests for both pass; the API docs are still to be written.", keywords: ["payouts", "refunds", "idempotency key", "expiry"] },
            then: [{ by: "dana", do: "tick", criterion: 1, after: 6 }],
          },
        ],
      },
    ],
  },

  // -- tested ----------------------------------------------------------------------------------------
  {
    id: "tax-per-line",
    sessions: [
      {
        by: "dana", agent: "claude", repo: "payments-api", branch: "tax-per-line", at: day(2, "09:15"),
        turns: [
          {
            prompt: "Our tax is a cent off from what the accounting export shows on some invoices. I think we round the invoice total and they round each line. Switch us to rounding per line.",
            digging: 4,
            steps: [
              step("Confirming where the rounding happens.", read("src/billing/tax.py"), read("src/billing/invoice.py")),
              step("You're right: tax is computed on the subtotal and rounded once.", edit("src/billing/tax.py"), edit("src/billing/invoice.py"), edit("tests/billing/test_tax.py")),
              step("", fails("pytest -q", "E   AssertionError: Decimal('20.01') != Decimal('20.00')  (tests/billing/test_invoice.py::test_total)\n1 failed, 233 passed in 18.77s")),
              step("That test had the old rounding written into it. With per-line rounding 20.01 is the right total.", edit("tests/billing/test_invoice.py"), run("pytest -q", "234 passed in 18.90s")),
            ],
            reply: "Tax is now rounded on each line and then added up, which matches the accounting export. One existing test expected the old total, so I corrected it. Invoices already issued are not changed.",
            summary: { title: "Round tax per invoice line", description: "Invoices could differ from the accounting export by a cent because tax was rounded once on the total. It is now rounded on each line and summed. One test that had the old rounding built in was corrected and the full suite passes. Issued invoices are left as they are.", keywords: ["tax", "rounding", "invoices", "accounting export"] },
          },
        ],
      },
    ],
  },
  {
    // Two sessions on one branch, a day apart: the second picks the card up again.
    id: "slow-export",
    sessions: [
      {
        by: "lee", agent: "claude", repo: "payments-api", branch: "faster-export", at: day(4, "10:50"),
        turns: [
          {
            prompt: "The transactions export takes 4 minutes for our biggest merchant. Find out where the time goes.",
            digging: 7,
            steps: [
              step("Let me see the query it runs.", read("src/exports/transactions.py")),
              step("", run("psql -d payments_dev -c 'explain analyze select …'", "Seq Scan on transactions  (actual time=0.03..201944.12 rows=1840223)\n  Filter: (merchant_id = 8812)")),
            ],
            reply: "Almost all of it is one sequential scan: there is no index on merchant and date together. It also loads every row into memory before writing the file. An index fixes the first and streaming fixes the second.",
            summary: { title: "Find what slows the transactions export", description: "The export takes four minutes for the largest merchant. Most of that is a full table scan, as nothing indexes merchant and date together, and every row is held in memory before the file is written. An index and streaming are proposed; neither is done yet.", keywords: ["transactions export", "index", "performance"] },
          },
        ],
      },
      {
        by: "lee", agent: "claude", repo: "payments-api", branch: "faster-export", at: day(3, "14:10"),
        turns: [
          {
            prompt: "Do both: add the index without locking the table, and stream the rows.",
            digging: 3,
            steps: [
              step("The index goes in concurrently, so writes carry on while it builds.", edit("migrations/0044_transactions_merchant_date.py"), edit("src/exports/transactions.py")),
              step("", edit("tests/exports/test_transactions.py"), run("pytest -q", "238 passed in 19.66s")),
              step("Timing it on the development copy.", run("python -m tools.time_export --merchant 8812", "1,840,223 rows in 11.8s, peak memory 74 MB")),
            ],
            reply: "The export for that merchant went from about 4 minutes to 12 seconds on the development copy, using 74 MB of memory. The index is built without locking the table.",
            summary: { title: "Speed up the transactions export", description: "The export for the largest merchant drops from four minutes to about 12 seconds on a development copy. A new index on merchant and date, built without locking the table, replaces a full scan, and rows are streamed instead of held in memory. The full suite passes; it is not committed yet.", keywords: ["transactions export", "index", "streaming", "performance"] },
          },
        ],
      },
    ],
  },

  // -- completed -------------------------------------------------------------------------------------
  {
    id: "iban-check",
    sessions: [
      {
        by: "lee", agent: "opencode", repo: "payments-api", at: day(7, "11:20"),
        turns: [
          {
            prompt: "Payouts to a mistyped IBAN fail two days later at the bank. Check the IBAN when the payout is created and return a clear error.",
            digging: 3,
            steps: [
              step("Looking at how the payout request is validated.", branch("check-iban"), read("src/api/payouts.py")),
              step("An IBAN carries its own checksum, so this needs no outside service.", edit("src/billing/iban.py"), edit("src/api/payouts.py"), edit("tests/billing/test_iban.py")),
              step("", run("pytest -q", "229 passed in 18.31s")),
              step("", commit("Check the IBAN when a payout is created", 3)),
              step("", push(), pr(478, "Check the IBAN when a payout is created")),
            ],
            reply: "A payout with an invalid IBAN is refused straight away, and the error says whether the length, the country or the checksum is wrong. Pull request 478 is open.",
            summary: { title: "Check IBANs before creating a payout", description: "A mistyped IBAN used to fail at the bank two days later. Payout creation now checks its length, country and checksum and returns an error naming the problem. All tests pass and pull request 478 is open for review.", keywords: ["payouts", "IBAN", "validation"] },
          },
        ],
      },
    ],
  },
  {
    // Opened as a pull request with no test run: Completed, flagged Untested.
    id: "gateway-request-ids",
    sessions: [
      {
        by: "dana", agent: "claude", repo: "payments-api", at: day(3, "16:35"),
        turns: [
          {
            prompt: "When we open a ticket with the gateway they always ask for their request ID and we don't log it. Log it on every charge and refund, then open a PR.",
            steps: [
              step("The gateway returns it as a response header.", branch("log-gateway-ids"), read("src/gateway/client.py")),
              step("", edit("src/gateway/client.py"), edit("src/gateway/errors.py")),
              step("", commit("Log the gateway's request ID", 2)),
              step("", push(), pr(484, "Log the gateway's request ID")),
            ],
            reply: "Every charge and refund now logs the gateway's request ID, and a gateway error includes it in its message. Opened pull request 484. I have not run the tests.",
            summary: { title: "Log gateway request IDs", description: "The gateway's support team asks for a request ID that was never kept. Each charge and refund now logs it, and gateway errors include it. Pull request 484 is open. The tests have not been run on this change.", keywords: ["logging", "gateway", "support"] },
          },
        ],
      },
    ],
  },
  {
    id: "psycopg3",
    sessions: [
      {
        by: "lee", agent: "codex", repo: "payments-api", at: day(13, "09:40"),
        turns: [
          {
            prompt: "Upgrade us from psycopg2 to psycopg 3. Keep the connection pool settings the same.",
            digging: 8,
            steps: [
              step("First, everywhere the driver is used directly.", branch("psycopg3"), run("rg -ln psycopg2", "src/db.py\nsrc/exports/transactions.py\ntests/conftest.py\nrequirements.txt")),
              step("", edit("requirements.txt"), edit("src/db.py"), edit("src/exports/transactions.py"), edit("tests/conftest.py")),
              step("", fails("pytest -q", "E   psycopg.errors.IndeterminateDatatype: could not determine data type of parameter $2\n6 failed, 219 passed in 20.15s")),
              step("The new driver does not guess the type of a null parameter, so those queries need a cast.", edit("src/models/charge.py"), edit("src/models/payout.py")),
              step("", run("pytest -q", "225 passed in 17.48s")),
            ],
            reply: "We are on psycopg 3 with the same pool settings. Six queries passed a null without a type, which the new driver refuses, so those now have a cast. All 225 tests pass.",
            summary: { title: "Upgrade the Postgres driver to psycopg 3", description: "The API now uses psycopg 3 in place of psycopg2 with the same pool settings. Six queries that passed untyped nulls needed a cast. The full suite passes; it still has to be reviewed and merged.", keywords: ["psycopg", "Postgres", "upgrade"] },
          },
          {
            after: 34,
            prompt: "Commit it, open a PR, and merge once it's green.",
            steps: [
              step("", commit("Upgrade to psycopg 3", 6)),
              step("", push(), pr(466, "Upgrade to psycopg 3")),
              step("", run("gh pr checks 466 --watch", "All checks were successful\n0 failing, 5 successful"), merge(466, "Upgrade to psycopg 3")),
            ],
            reply: "Pull request 466 passed its checks and is merged. It goes out with the next deploy.",
            summary: { title: "Upgrade the Postgres driver to psycopg 3", description: "The API now uses psycopg 3 in place of psycopg2 with the same pool settings. Six queries that passed untyped nulls needed a cast. All tests pass and pull request 466 is merged, ready for the next deploy.", keywords: ["psycopg", "Postgres", "upgrade"] },
          },
        ],
      },
    ],
  },

  // -- deployed --------------------------------------------------------------------------------------
  {
    id: "zero-decimal",
    sessions: [
      {
        by: "dana", agent: "claude", repo: "payments-api", branch: "core-88-zero-decimal-currencies", at: day(4, "09:05"),
        turns: [
          {
            prompt: "A customer in Japan was charged 120,000 yen for a 1,200 yen order. We multiply every amount by 100 before sending it to the gateway. Fix it for every currency without decimals, not only yen.",
            digging: 5,
            steps: [
              step("Checking how amounts are converted.", read("src/gateway/client.py"), run("rg -n '\\* 100' src", "src/gateway/client.py:77:    \"amount\": int(amount * 100),\nsrc/api/refunds.py:52:    cents = int(amount * 100)")),
              step("Two places assume two decimals. I'll replace both with one conversion that knows each currency.", edit("src/billing/currency.py"), edit("src/gateway/client.py"), edit("src/api/refunds.py"), edit("tests/billing/test_currency.py")),
              step("", run("pytest -q", "231 passed in 18.55s")),
            ],
            reply: "Amounts are converted using each currency's own number of decimals: none for yen and won, three for the Kuwaiti dinar. Charges and refunds share the same code. All tests pass.",
            summary: { title: "Fix amounts in currencies without decimals", description: "A customer was charged 100 times too much in yen because every amount was multiplied by 100. Charges and refunds now convert using each currency's real number of decimals. The full suite passes; it is not deployed yet.", keywords: ["currency", "yen", "gateway amounts"] },
          },
          {
            after: 12,
            prompt: "Ship it. PR, merge, deploy. I'll refund the customer by hand.",
            steps: [
              step("", commit("CORE-88 Convert amounts by each currency's decimals", 4)),
              step("", push(), pr(482, "Convert amounts by each currency's decimals")),
              step("", merge(482, "Convert amounts by each currency's decimals")),
              step("", run("scripts/deploy.sh production", "payments-api: 6 of 6 instances updated\nhealth check passed\nDeployed to production in 3m12s")),
            ],
            reply: "Deployed to production; all six instances are healthy.",
            summary: { title: "Fix amounts in currencies without decimals", description: "A customer was charged 100 times too much in yen because every amount was multiplied by 100. Charges and refunds now convert using each currency's real number of decimals. Merged in pull request 482 and live in production.", keywords: ["currency", "yen", "gateway amounts"] },
          },
        ],
      },
    ],
  },
  {
    // Deployed, and then the next prompt in the same session opens a follow-up card.
    id: "expired-cards",
    sessions: [
      {
        by: "lee", agent: "claude", repo: "payments-api", at: day(9, "13:15"),
        turns: [
          {
            prompt: "We try to renew subscriptions on cards that have already expired, and the gateway charges us for every failed attempt. Skip those.",
            digging: 3,
            steps: [
              step("Finding the renewal job.", branch("skip-expired-cards"), read("src/jobs/renewals.py")),
              step("", edit("src/jobs/renewals.py"), edit("src/models/card.py"), edit("tests/jobs/test_renewals.py")),
              step("", run("pytest -q", "227 passed in 18.02s")),
              step("", commit("Skip renewal when the card has expired", 3)),
              step("", push(), pr(473, "Skip renewal when the card has expired")),
              step("", merge(473, "Skip renewal when the card has expired"), run("scripts/deploy.sh production", "payments-api: 6 of 6 instances updated\nhealth check passed\nDeployed to production in 3m05s")),
            ],
            reply: "Renewal now skips expired cards and marks the subscription as needing a new one. It is live. Nobody is told about it yet, though: the customer finds out when their subscription stops.",
            summary: { title: "Skip renewals on expired cards", description: "Renewals were attempted on expired cards, and each failure cost a gateway fee. The job now skips them and marks the subscription as needing a new card. Tested, merged in pull request 473 and live in production.", keywords: ["renewals", "expired cards", "gateway fees"] },
          },
          {
            after: 21, opens: "expired-card-email",
            prompt: "Good point. Email the customer 14 days before their card expires, and again on the day.",
            digging: 2,
            steps: [
              step("There is already a template for failed payments I can follow.", branch("expiring-card-email"), read("src/emails/payment_failed.py")),
              step("", edit("src/emails/card_expiring.py"), edit("src/jobs/card_reminders.py"), edit("tests/jobs/test_card_reminders.py")),
              step("", run("pytest -q", "233 passed in 18.44s")),
            ],
            reply: "Customers get one email 14 days before their card expires and one on the day, and neither is sent twice. All tests pass. The wording needs someone to look at it before it goes out.",
            summary: { title: "Email customers before their card expires", description: "Follows the change that skips renewals on expired cards. Customers are emailed 14 days before the card expires and again on the day, never twice for the same date. All tests pass; the wording still needs a review before release.", keywords: ["expired cards", "email", "reminders"] },
          },
        ],
      },
    ],
  },
  { id: "expired-card-email" },
  {
    // A hotfix: live within minutes, with no test run. Deployed, flagged Untested.
    id: "retry-after",
    sessions: [
      {
        by: "lee", agent: "claude", repo: "payments-api", at: day(11, "17:48"),
        turns: [
          {
            prompt: "The gateway is rate limiting us and we hammer it harder each time. Respect their Retry-After header. This is an incident, get it out now and we'll test after.",
            steps: [
              step("", branch("respect-retry-after"), read("src/gateway/client.py")),
              step("", edit("src/gateway/client.py")),
              step("", commit("Wait as long as the gateway asks", 1), push()),
              step("", run("scripts/deploy.sh production --skip-checks", "payments-api: 6 of 6 instances updated\nDeployed to production in 1m40s")),
            ],
            reply: "Deployed. The client waits for the time in Retry-After, up to 30 seconds, before trying again. It has no test yet.",
            summary: { title: "Respect the gateway's Retry-After header", description: "During an incident the client kept retrying while the gateway was rate limiting it. It now waits as long as the gateway asks, up to 30 seconds. It went straight to production and still needs a test.", keywords: ["gateway", "rate limit", "incident", "Retry-After"] },
          },
        ],
      },
    ],
  },

  // -- questions -------------------------------------------------------------------------------------
  {
    id: "q-captures",
    sessions: [
      {
        by: "lee", agent: "claude", repo: "payments-api", at: day(6, "15:05"),
        turns: [
          {
            prompt: "How do we store a charge that was only partly captured?",
            steps: [step("", read("src/models/charge.py"), run("rg -n 'captured_amount' src", "src/models/charge.py:29:    captured_amount = Column(Numeric)\nsrc/api/charges.py:88:    charge.captured_amount = amount"))],
            reply: "On the charge itself: `amount` is what was authorised and `captured_amount` is what was taken. There is one row however many captures there were, so the separate captures are not kept.",
            summary: { title: "How partial captures are stored", description: "A question about the data model. A charge keeps the authorised amount and the captured amount on one row; separate captures are not recorded.", keywords: ["captures", "charges", "data model"] },
          },
        ],
      },
    ],
  },
];
