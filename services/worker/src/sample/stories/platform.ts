// Platform: the servers everything runs on (Terraform) and the service that sends emails (Go). The
// team's rule is that work is completed when it is merged, not when its pull request is opened.
import { ago, branch, commit, day, edit, fails, merge, pr, push, read, run, step, type Story } from "../story";

export const PLATFORM: Story[] = [
  // -- planned ---------------------------------------------------------------------------------------
  {
    id: "staging-database",
    plan: {
      by: "priya", at: day(3, "11:30"), team: "PLT", owner: "priya", priority: "P1", due: 10, repo: "infra",
      title: "Move the staging database to its own cluster",
      description: "Load tests on staging slow down the build machines, because both use the same cluster.",
      criteria: ["Staging has its own cluster, a third of production's size", "The move takes less than 15 minutes", "The old database is kept for a week"],
    },
  },
  { id: "deploy-runbook", plan: { by: "noah", at: day(6, "14:45"), team: "PLT", owner: "noah", priority: "P2", repo: "infra", title: "Write a runbook for a failed deploy", description: "Last time only Priya knew what to do, and Priya was on a plane." } },
  { id: "unused-images", plan: { by: "priya", at: day(9, "10:15"), team: "PLT", priority: "P3", repo: "infra", title: "Delete container images nobody uses", description: "We store about 9,000 images and run 40 of them." } },

  // -- in progress -----------------------------------------------------------------------------------
  {
    // Claude Code under Remote Control: recorded by the harness's hooks, never the router.
    id: "faster-ci",
    sessions: [
      {
        by: "noah", agent: "remote", repo: "infra", branch: "faster-ci", at: day(1, "11:20"),
        turns: [
          {
            prompt: "CI takes 19 minutes and most of it looks like waiting. Find out what it waits for.",
            steps: [step("", run("gh run view --log | rg 'took' | sort -k2 -rn | head -3", "install dependencies took 6m41s\nbuild images took 5m12s\nunit tests took 3m30s")), step("", run("rg -n 'cache' ci/build.yml", ""))],
            reply: "Nothing is cached between runs, so every build installs all the dependencies and rebuilds every image layer. That is 12 of the 19 minutes.",
            summary: { title: "Find what makes CI slow", description: "A CI run takes 19 minutes. Twelve of them go on installing dependencies and rebuilding images, since nothing is cached between runs.", keywords: ["CI", "build time", "cache"] },
          },
          {
            after: 11,
            prompt: "Cache both, and run the unit tests at the same time as the image build.",
            steps: [step("", edit("ci/build.yml"), edit("ci/cache.tf")), step("", commit("Cache dependencies and image layers in CI", 2), push())],
            reply: "Dependencies and image layers are cached, and tests run beside the image build. The first run on this branch fills the cache, so the second one will show the real time.",
            summary: { title: "Cut CI time with caching", description: "CI now caches dependencies and image layers and runs the unit tests beside the image build. It took 19 minutes, 12 of them spent rebuilding the same things. The change is pushed on a branch; the new time is not measured yet.", keywords: ["CI", "build time", "cache"] },
          },
        ],
      },
    ],
  },
  {
    id: "shipment-emails",
    sessions: [
      {
        by: "noah", agent: "claude", repo: "notifications", branch: "one-shipping-email", at: ago(320),
        turns: [
          {
            prompt: "When an order ships in three parcels we send three emails within a minute. Wait a bit and send one that lists all of them.",
            digging: 5,
            steps: [
              step("", read("internal/orders/shipments.go"), read("internal/email/send.go")),
              step("Shipments for the same order will be held for ten minutes and sent together.", edit("internal/orders/shipments.go"), edit("internal/email/render.go"), edit("internal/orders/shipments_test.go")),
              step("", run("go test ./internal/orders", "ok  \tacme/notifications/internal/orders\t0.412s")),
            ],
            reply: "Parcels from the same order that ship within ten minutes now share one email. The tests for that package pass. The email template still says \"your parcel\", so it needs a version for several.",
            summary: { title: "Send one email for orders with several parcels", description: "An order shipped in several parcels sent one email for each. Parcels shipped within ten minutes of each other now share one. The package's tests pass; the wording for several parcels is still to be written.", keywords: ["shipping", "email", "parcels"] },
          },
        ],
      },
    ],
  },
  {
    // A long hunt with many prompts: what a costly card looks like.
    id: "worker-memory",
    sessions: [
      {
        by: "priya", agent: "claude", repo: "notifications", branch: "worker-memory", at: day(5, "09:10"),
        turns: [
          {
            prompt: "The queue workers climb to 2 GB over about six hours and get killed. Here is what I know: it started around the time we added order notes to emails. Find the leak.",
            digging: 18,
            steps: [step("", read("internal/queue/consumer.go"), read("internal/email/render.go")), step("", run("go tool pprof -top heap.out | head -6", "flat  flat%  cum\n1.21GB 71.4%  html/template.(*Template).AddParseTree\n0.22GB 12.9%  bytes.growSlice\n0.06GB  3.5%  internal/store.(*Store).Load"))],
            subagent: { ask: "List every place a template is parsed or cloned at run time, with file and line. Research only.", finds: [run("rg -n 'template\\.|\\.Clone\\(' internal", "internal/email/render.go:28:\tt := template.Must(base.Clone())\ninternal/email/render.go:34:\tcache[order.ID] = t")], report: "One place: internal/email/render.go clones the base template for each order at line 28 and keeps it in a map at line 34. Nothing removes entries." },
            reply: "Most of the memory is parsed templates. render.go makes a copy of the email template for each order and keeps every one in a map that nothing ever empties.",
            summary: { title: "Find the memory leak in the queue workers", description: "Queue workers grow to 2 GB over six hours and are killed. Most of the memory is email templates: one is copied for every order and kept in a map that is never emptied. Nothing has been changed yet.", keywords: ["memory leak", "queue worker", "templates"] },
          },
          {
            after: 22,
            prompt: "That explains most of it. Parse the templates once at startup and pass the order in as data.",
            digging: 8,
            steps: [step("", edit("internal/email/render.go"), edit("cmd/server/main.go")), step("", run("go test ./...", "ok  \tacme/notifications/internal/email\t0.655s\nok  \tacme/notifications/internal/orders\t0.398s\nok  \tacme/notifications/internal/queue\t1.204s")), step("", commit("Parse email templates once", 2))],
            reply: "Templates are parsed once when the worker starts. All tests pass. I'd watch it on staging for a few hours before calling it fixed.",
            summary: { title: "Fix the memory leak in the queue workers", description: "Email templates were copied for every order and never released. They are now parsed once at startup. All tests pass and the change is committed; it has to run on staging for a few hours to confirm that memory stays flat.", keywords: ["memory leak", "queue worker", "templates"] },
          },
        ],
      },
      {
        by: "priya", agent: "claude", repo: "notifications", branch: "worker-memory", at: day(2, "09:35"),
        turns: [
          {
            prompt: "It ran on staging for two days. Much better, but it still grows about 40 MB an hour. There must be a second one.",
            digging: 21,
            steps: [step("", run("go tool pprof -top -base heap-1.out heap-2.out | head -4", "flat  flat%  cum\n38.4MB 82.1%  time.NewTimer\n 4.1MB  8.8%  internal/queue.(*Consumer).retry")), step("", read("internal/queue/retry.go"))],
            reply: "Found it. Each message starts a 24-hour timer for its last retry, and the timer is not stopped when the message succeeds. Every message sent in the last day is still held in memory.",
            summary: { title: "Fix the memory leak in the queue workers", description: "Parsing templates once fixed most of the growth, but workers still gained 40 MB an hour on staging. The rest comes from a 24-hour retry timer that is started for every message and not stopped when the message succeeds.", keywords: ["memory leak", "queue worker", "retry timer"] },
          },
          {
            after: 7,
            prompt: "Stop the timer on success, and add a test that fails if one is left running.",
            digging: 5,
            steps: [step("", edit("internal/queue/retry.go"), edit("internal/queue/consumer_test.go")), step("", fails("go test ./internal/queue", "--- FAIL: TestNoTimersLeft (0.21s)\n    consumer_test.go:118: 1 timer still running after a cancelled message\nFAIL\tacme/notifications/internal/queue\t1.377s")), step("A cancelled message leaves one behind as well.", edit("internal/queue/consumer.go"))],
            reply: "The timer is stopped when a message succeeds, and the new test caught a second case: a cancelled message. I've changed that too but have not run the tests again yet.",
            summary: { title: "Fix the memory leak in the queue workers", description: "Two causes were found: email templates kept for every order, and retry timers left running after a message succeeded or was cancelled. Both are changed. The new test failed on the cancelled case and has not been run again since that fix.", keywords: ["memory leak", "queue worker", "retry timer", "templates"] },
          },
        ],
      },
    ],
  },
  {
    // Work that no agent does: planned and moved by hand.
    id: "backup-retention",
    plan: {
      by: "priya", at: day(7, "13:40"), team: "PLT", owner: "priya", priority: "P2", due: 4,
      title: "Agree how long we keep backups",
      description: "Legal asks for seven years of invoices, and we keep every backup for 90 days. Settle what is kept for how long, and who can restore it.",
      criteria: ["Legal has signed it off", "The answer is in the handbook"],
      moved: { by: "priya", to: "in_progress", at: day(3, "10:10") },
    },
  },

  // -- tested ----------------------------------------------------------------------------------------
  {
    // A pull request is open, and this team completes work on merge: it waits in Tested.
    id: "dead-letters",
    sessions: [
      {
        by: "noah", agent: "remote", repo: "notifications", branch: "dead-letter-queue", at: day(2, "13:05"),
        turns: [
          {
            prompt: "A message that can't be parsed is retried forever and blocks the ones behind it. After five tries, move it to a separate queue and carry on.",
            steps: [step("", edit("internal/queue/consumer.go"), edit("internal/queue/deadletter.go"), edit("internal/queue/consumer_test.go")), step("", run("go test ./...", "ok  \tacme/notifications/internal/email\t0.640s\nok  \tacme/notifications/internal/orders\t0.377s\nok  \tacme/notifications/internal/queue\t1.411s")), step("", commit("Move messages that keep failing to a dead-letter queue", 3), push()), step("", pr(301, "Move messages that keep failing to a dead-letter queue"))],
            reply: "After five failed tries a message moves to the dead-letter queue, with the error that stopped it, and the next one is handled. All tests pass. Pull request 301 is waiting for a review.",
            summary: { title: "Set aside messages that keep failing", description: "A message that could not be read was retried forever and held up the queue. After five tries it now moves to a dead-letter queue with its error. All tests pass; pull request 301 is open and waiting to be merged.", keywords: ["queue", "dead-letter", "retries"] },
          },
        ],
      },
    ],
  },
  {
    id: "backup-restore",
    sessions: [
      {
        by: "priya", agent: "claude", repo: "infra", branch: "restore-check", at: day(4, "15:50"),
        turns: [
          {
            prompt: "We take backups every night and have never restored one. Write a check that restores last night's into a scratch database and compares row counts, so it can run weekly.",
            digging: 4,
            steps: [step("", read("scripts/restore-check.sh"), read("modules/database/main.tf")), step("", edit("scripts/restore-check.sh"), edit("modules/database/restore.tf")), step("", fails("make verify", "restore-check: orders 4,118,220 rows, expected 4,118,907\nmake: *** [verify] Error 1")), step("Rows written after the backup started are being counted. It should compare with the count taken when the backup began.", edit("scripts/restore-check.sh"), run("make verify", "restore-check: 41 tables restored in 8m12s, all row counts match"))],
            reply: "Last night's backup restores in just over 8 minutes and all 41 tables match. The check is ready for a weekly schedule.",
            summary: { title: "Check every week that backups can be restored", description: "Backups had never been restored. A new check restores the latest one into a scratch database and compares row counts. It passes on last night's backup, 41 tables in about eight minutes. Scheduling it and merging are still to do.", keywords: ["backups", "restore", "verification"] },
          },
        ],
      },
    ],
  },

  // -- completed -------------------------------------------------------------------------------------
  {
    id: "health-checks",
    sessions: [
      {
        by: "noah", agent: "claude", repo: "notifications", branch: "health-checks", at: day(6, "10:55"),
        turns: [
          {
            prompt: "The load balancer thinks the service is healthy even when it has lost the queue. Add a check that looks at the queue and the database. Merge when green.",
            digging: 3,
            steps: [step("", read("cmd/server/main.go")), step("", edit("cmd/server/health.go"), edit("cmd/server/main.go"), edit("cmd/server/health_test.go")), step("", run("go test ./...", "ok  \tacme/notifications/cmd/server\t0.288s\nok  \tacme/notifications/internal/queue\t1.198s")), step("", commit("Report unhealthy when the queue or database is gone", 3), push()), step("", pr(296, "Report unhealthy when the queue or database is gone"), merge(296, "Report unhealthy when the queue or database is gone"))],
            reply: "The health check now fails when the queue or the database cannot be reached for 15 seconds, so a short blip does not take an instance out. Merged in pull request 296.",
            summary: { title: "Check the queue and database in health checks", description: "The service reported itself healthy after losing its queue. Its health check now covers the queue and the database and allows 15 seconds for a blip. All tests pass and pull request 296 is merged.", keywords: ["health check", "load balancer", "queue"] },
          },
        ],
      },
    ],
  },
  {
    id: "build-logs",
    sessions: [
      {
        by: "priya", agent: "opencode", repo: "infra", branch: "rotate-build-logs", at: day(8, "11:15"),
        turns: [
          {
            prompt: "Build machines fill their disks with logs every couple of weeks. Rotate them daily, keep seven days, and merge it.",
            steps: [step("", edit("modules/builders/logrotate.tf")), step("", run("terraform validate", "Success! The configuration is valid."), commit("Rotate logs on the build machines", 1)), step("", push(), pr(212, "Rotate logs on the build machines")), step("", merge(212, "Rotate logs on the build machines"))],
            reply: "Logs are rotated daily and kept for seven days. Merged in pull request 212. It reaches each machine the next time it is replaced.",
            summary: { title: "Rotate logs on the build machines", description: "Build machines ran out of disk space every couple of weeks. Their logs are now rotated daily and kept for seven days. The configuration is valid and pull request 212 is merged; nothing tested it on a machine.", keywords: ["logs", "disk space", "build machines"] },
          },
        ],
      },
    ],
  },
  {
    // Finished outside the agent, so a person moved it: the badge says so.
    id: "old-flags",
    sessions: [
      {
        by: "noah", agent: "claude", repo: "notifications", branch: "remove-old-flags", at: day(10, "14:30"),
        turns: [
          {
            prompt: "List the feature flags that have been on for everyone for more than three months and remove them from the code.",
            digging: 3,
            steps: [step("", run("rg -n 'flags\\.On\\(' internal | wc -l", "14")), step("", edit("internal/email/render.go"), edit("internal/orders/shipments.go"), edit("internal/store/flags.go"))],
            reply: "Six of the fourteen flags have been on for everyone since the spring, and their old branches are gone from the code. The flags themselves still exist in the admin tool, which I can't reach.",
            summary: { title: "Remove feature flags that are always on", description: "Six of fourteen feature flags had been on for everyone for over three months, so the code for the other case was removed. The flags still have to be deleted in the admin tool by hand.", keywords: ["feature flags", "cleanup"] },
            then: [{ by: "noah", do: "move", to: "completed", after: 140 }],
          },
        ],
      },
    ],
  },

  // -- deployed --------------------------------------------------------------------------------------
  {
    id: "cluster-upgrade",
    sessions: [
      {
        by: "priya", agent: "claude", repo: "infra", branch: "cluster-upgrade", at: day(13, "13:20"),
        turns: [
          {
            prompt: "Upgrade the cluster by one minor version. Staging first, check nothing uses an API that was removed.",
            digging: 9,
            steps: [step("", run("kubectl get --raw /metrics | rg requested_deprecated_apis", "apiserver_requested_deprecated_apis{group=\"policy\",resource=\"podsecuritypolicies\"} 1")), step("One thing still uses a removed API: the old log collector.", edit("modules/cluster/main.tf"), edit("modules/logging/main.tf")), step("", run("make apply ENV=staging", "Apply complete! Resources: 1 added, 4 changed, 1 destroyed."), run("make verify", "nodes ready 6/6, pods ready 118/118"))],
            reply: "Staging is upgraded and healthy. The old log collector used a removed API, so I moved it to the supported one first.",
            summary: { title: "Upgrade the Kubernetes cluster", description: "Staging runs the next minor version and every check passes. The old log collector used a removed API and was moved to the supported one first. Production is next.", keywords: ["Kubernetes", "upgrade", "staging"] },
          },
          {
            after: 45,
            prompt: "Staging looks good after the soak. Go ahead with production.",
            steps: [step("", commit("Upgrade the cluster by one minor version", 2), push()), step("", pr(207, "Upgrade the cluster by one minor version"), merge(207, "Upgrade the cluster by one minor version")), step("", run("make apply ENV=prod", "Apply complete! Resources: 1 added, 4 changed, 1 destroyed."), run("make verify", "nodes ready 14/14, pods ready 312/312"))],
            reply: "Production is upgraded. All 14 nodes and 312 pods are healthy, and no requests were dropped while the nodes were replaced.",
            summary: { title: "Upgrade the Kubernetes cluster", description: "Staging and production both run the next minor version. The old log collector was moved off a removed API first. All nodes and pods are healthy, and pull request 207 is merged and applied.", keywords: ["Kubernetes", "upgrade", "production"] },
          },
        ],
      },
    ],
  },
  {
    id: "duplicate-emails",
    sessions: [
      {
        by: "noah", agent: "claude", repo: "notifications", branch: "duplicate-emails", at: day(5, "14:05"),
        turns: [
          {
            prompt: "Some customers get the same \"your order has shipped\" email twice, always a few minutes apart. Fix it and get it live today.",
            digging: 6,
            steps: [step("", read("internal/queue/consumer.go"), read("internal/email/send.go")), step("If a worker is slow to confirm a message, the queue hands it to another worker, and both send the email.", edit("internal/email/send.go"), edit("internal/store/sent.go"), edit("internal/email/send_test.go")), step("", run("go test ./...", "ok  \tacme/notifications/internal/email\t0.702s\nok  \tacme/notifications/internal/queue\t1.190s")), step("", commit("Send each shipping email once", 3), push()), step("", pr(298, "Send each shipping email once"), merge(298, "Send each shipping email once")), step("", run("make apply ENV=prod", "notifications: 4 of 4 instances updated\nApply complete!"))],
            reply: "Each email is recorded before it is sent, so a second worker sees that it has gone out. It is live, and no duplicates have been sent since.",
            summary: { title: "Stop sending shipping emails twice", description: "When a worker was slow to confirm a message, a second one sent the same email. Each email is now recorded before it goes out. All tests pass; merged in pull request 298 and live in production.", keywords: ["email", "duplicates", "queue"] },
          },
        ],
      },
    ],
  },

  // -- questions -------------------------------------------------------------------------------------
  {
    id: "q-node-size",
    sessions: [
      {
        by: "noah", agent: "claude", repo: "infra", at: day(3, "09:20"),
        turns: [
          {
            prompt: "Why are the staging nodes the same size as production's?",
            steps: [step("", read("envs/staging/main.tf"), run("git log --oneline -3 -- envs/staging/main.tf", "9c41e07 Match production for the spring load test\n51bd2aa Add staging\n"))],
            reply: "They were made larger for the load test in the spring and never changed back. Before that they were half the size.",
            summary: { title: "Why staging nodes match production's size", description: "A question about staging's cost. The nodes were enlarged for a load test in the spring and never changed back; they used to be half the size.", keywords: ["staging", "node size", "cost"] },
          },
        ],
      },
    ],
  },
];
