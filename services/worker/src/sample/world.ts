// The made-up company the sample data is about: its people, teams and repositories. Every address
// ends in .test or .example, which can never belong to anyone (RFC 2606).
import type { Person, Repo, TeamPrefix } from "./story";

export const PEOPLE: Record<Person, { name: string; email: string; litellmUserId: string; orgRole: "owner" | "admin" | "viewer" | null; home: TeamPrefix; teams: Partial<Record<TeamPrefix, "admin" | "member" | "viewer">> }> = {
  // Dana, Lee and Sam are the development seed's (packages/db/src/seed.ts); they are repeated for their teams.
  dana: { name: "Dana Okafor", email: "dana@acme.test", litellmUserId: "user-dana", orgRole: "admin", home: "PAY", teams: { PAY: "admin", WEB: "member" } },
  lee: { name: "Lee Tanaka", email: "lee@acme.test", litellmUserId: "user-lee", orgRole: null, home: "PAY", teams: { PAY: "member" } },
  sam: { name: "Sam Rivera", email: "sam@acme.test", litellmUserId: "user-sam", orgRole: null, home: "WEB", teams: { WEB: "member" } },
  priya: { name: "Priya Raman", email: "priya@acme.test", litellmUserId: "user-priya", orgRole: "owner", home: "PLT", teams: { PLT: "admin" } },
  mateo: { name: "Mateo Silva", email: "mateo@acme.test", litellmUserId: "user-mateo", orgRole: null, home: "MOB", teams: { MOB: "admin" } },
  ingrid: { name: "Ingrid Solberg", email: "ingrid@acme.test", litellmUserId: "user-ingrid", orgRole: null, home: "MOB", teams: { MOB: "member", WEB: "admin" } },
  noah: { name: "Noah Adeyemi", email: "noah@acme.test", litellmUserId: "user-noah", orgRole: null, home: "PLT", teams: { PLT: "member" } },
  grace: { name: "Grace Whitfield", email: "grace@acme.test", litellmUserId: "user-grace", orgRole: "viewer", home: "WEB", teams: { WEB: "member" } },
};

/** Someone who left: disabled, kept for the work they did. */
export const LEAVER = { name: "Victor Lindqvist", email: "victor@acme.test" };

/** The two teams the development seed does not make. */
export const MORE_TEAMS = [
  { name: "Mobile", keyPrefix: "MOB" as const, litellmTeamId: "team-mobile" },
  { name: "Platform", keyPrefix: "PLT" as const, litellmTeamId: "team-platform" },
];

/** What each team decided: who reads prompts, and what counts as done. Between them they show every setting. */
export const TEAM_RULES: Record<TeamPrefix, { promptVisibility: "summaries" | "owner" | "team"; completedOn: "pr_opened" | "pr_merged"; partialTestsReachTested: boolean; testCommands: string[]; deployCommands: string[] }> = {
  PAY: { promptVisibility: "team", completedOn: "pr_opened", partialTestsReachTested: false, testCommands: [], deployCommands: ["^(\\./)?scripts/deploy\\.sh prod"] },
  WEB: { promptVisibility: "owner", completedOn: "pr_opened", partialTestsReachTested: false, testCommands: [], deployCommands: ["^pnpm deploy:prod\\b"] },
  MOB: { promptVisibility: "summaries", completedOn: "pr_opened", partialTestsReachTested: true, testCommands: [], deployCommands: ["^fastlane release\\b"] },
  PLT: { promptVisibility: "summaries", completedOn: "pr_merged", partialTestsReachTested: false, testCommands: ["^make verify\\b"], deployCommands: ["^make apply ENV=prod\\b"] },
};

/** Each repository's team and the files an agent reads when it looks around. `data-exports` belongs to no team yet. */
export const REPOS: Record<Repo, { team: TeamPrefix | null; files: string[] }> = {
  "payments-api": {
    team: "PAY",
    files: ["src/api/charges.py", "src/api/refunds.py", "src/api/payouts.py", "src/billing/invoice.py", "src/billing/tax.py", "src/gateway/client.py", "src/gateway/errors.py", "src/models/charge.py", "src/models/payout.py", "src/webhooks/sender.py", "tests/conftest.py", "tests/api/test_charges.py"],
  },
  storefront: {
    team: "WEB",
    files: ["src/app/checkout/page.tsx", "src/app/product/[slug]/page.tsx", "src/cart/store.ts", "src/cart/total.ts", "src/components/Button.tsx", "src/components/ProductCard.tsx", "src/lib/api.ts", "src/lib/money.ts", "src/search/results.ts", "src/styles/tokens.css", "tests/cart.test.ts", "tests/checkout.test.tsx"],
  },
  "mobile-app": {
    team: "MOB",
    files: ["lib/main.dart", "lib/auth/session.dart", "lib/cart/cart_screen.dart", "lib/orders/order_list.dart", "lib/orders/order_detail.dart", "lib/push/handler.dart", "lib/net/client.dart", "lib/widgets/product_image.dart", "test/orders_test.dart", "test/push_test.dart"],
  },
  infra: {
    team: "PLT",
    files: ["modules/cluster/main.tf", "modules/cluster/variables.tf", "modules/database/main.tf", "modules/queue/main.tf", "envs/staging/main.tf", "envs/prod/main.tf", "ci/build.yml", "scripts/restore-check.sh", "Makefile"],
  },
  notifications: {
    team: "PLT",
    files: ["cmd/server/main.go", "internal/queue/consumer.go", "internal/queue/retry.go", "internal/email/render.go", "internal/email/send.go", "internal/orders/shipments.go", "internal/store/store.go", "internal/queue/consumer_test.go"],
  },
  "data-exports": { team: null, files: ["exports/orders.py", "exports/customers.py", "tests/test_orders.py"] },
};
