// `pnpm --filter @ambiently/worker capture <session>`: one stage 1 capture session
// (spec/pms-integration.md § Verification strategy), with the repository's .env loaded.
//   jira          the Jira REST API, with a service account, in the project TEST_JIRA_PROJECT names (required)
//   monday        the monday.com API (CAPTURE_CREATE_SERVICE_USER=1 also makes a service user)
//   service-user  whether that service user works as the org credential
// Webhook deliveries are captured with receiver.ts behind a tunnel and webhooks.ts (see webhooks.ts).
const SESSIONS: Record<string, () => Promise<unknown>> = {
  jira: () => import("./jira"),
  monday: () => import("./monday"),
  "service-user": () => import("./service-user"),
};
const what = process.argv[2];
if (!what || !(what in SESSIONS)) {
  console.error(`usage: pnpm --filter @ambiently/worker capture <${Object.keys(SESSIONS).join("|")}>`);
  process.exit(2);
}
await SESSIONS[what]();
export {};
