// Tokens for the capture sessions (spec/pms-integration.md § Verification strategy, stage 1).
//
//   Jira: a service account's OAuth 2.0 client credentials, TEST_JIRA_CLIENT_ID and
//     TEST_JIRA_CLIENT_SECRET, exchanged for a token here; or a token already in TEST_JIRA_ACCESS_TOKEN.
//   monday.com: a member's (or a service user's) API token in TEST_MONDAY_TOKEN.
//
// Nothing here is stored or printed.
import { need } from "./common";

export async function jiraClientCredentials(): Promise<string> {
  const res = await fetch("https://auth.atlassian.com/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ grant_type: "client_credentials", client_id: need("TEST_JIRA_CLIENT_ID"), client_secret: need("TEST_JIRA_CLIENT_SECRET"), audience: "api.atlassian.com" }),
  });
  const body = (await res.json()) as { access_token?: string; error?: string; error_description?: string };
  if (!body.access_token) throw new Error(`Atlassian refused the client-credentials grant: ${body.error ?? res.status} ${body.error_description ?? ""}`.trim());
  return body.access_token;
}

/** A Jira token from the environment, or from the service account's credentials. */
export async function jiraToken(): Promise<string> {
  return process.env.TEST_JIRA_ACCESS_TOKEN || jiraClientCredentials();
}

/** monday.com's token from the environment. */
export function mondayToken(): string {
  return need("TEST_MONDAY_TOKEN");
}
