// Connecting through Ambiently's OAuth apps (spec/pms-integration.md § Connecting a Jira site,
// § Connecting a monday.com account): what the authorization asks for, the code exchange, refreshing
// a connection's rotating tokens under its row lock, and Jira deliveries signed with the app's secret.
import { createHash, createHmac } from "node:crypto";
import { pmsConnection, pmsContainer } from "@ambiently/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { ToolError } from "../src/integrations/adapter";
import { checkDelivery, verifyJwt } from "../src/integrations/deliveries";
import { authorizeUrl, ConnectionTokens, exchangeCode, oauthCredential, pkcePair, readCredential, type OAuthTokens } from "../src/integrations/oauth";
import { openSecret, sealSecret } from "../src/integrations/secrets";
import { seededOrg, useDatabase } from "./db";

const db = useDatabase();
const JIRA_APP = { clientId: "jira-client", clientSecret: "jira-secret" };
const MONDAY_APP = { clientId: "monday-client", clientSecret: "monday-secret" };

/** A fetch that answers the token endpoint and keeps what it was sent. */
function tokenEndpoint(answer: (body: Record<string, string>, n: number) => { status?: number; body: unknown }, delayMs = 0) {
  const sent: { url: string; body: Record<string, string> }[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, string>;
    sent.push({ url: String(url), body });
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    const a = answer(body, sent.length);
    return new Response(JSON.stringify(a.body), { status: a.status ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
  return { fetch, sent };
}

const jwt = (claims: Record<string, unknown>, secret: string, alg = "HS256") => {
  const head = Buffer.from(JSON.stringify({ alg, typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${head}.${body}.${createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url")}`;
};

describe("authorizing an app", () => {
  it("sends the admin to Atlassian for the scopes the integration needs, with a refresh token", () => {
    const url = new URL(authorizeUrl("jira", JIRA_APP, { redirectUri: "http://localhost:4100/api/v1/integrations/oauth/jira/callback", state: "s-1" }));
    expect(url.origin + url.pathname).toBe("https://auth.atlassian.com/authorize");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      audience: "api.atlassian.com", client_id: "jira-client", response_type: "code", prompt: "consent", state: "s-1",
      redirect_uri: "http://localhost:4100/api/v1/integrations/oauth/jira/callback",
    });
    expect(url.searchParams.get("scope")!.split(" ")).toEqual(expect.arrayContaining(["read:jira-work", "write:jira-work", "read:jira-user", "manage:jira-webhook", "manage:jira-configuration", "offline_access"]));
  });

  it("sends the admin to monday.com with a PKCE challenge, installing the app first if the account lacks it", () => {
    const { verifier, challenge } = pkcePair();
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(challenge).toBe(createHash("sha256").update(verifier).digest("base64url"));
    const url = new URL(authorizeUrl("monday", MONDAY_APP, { redirectUri: "http://localhost:4100/cb", state: "s-2", codeChallenge: challenge }));
    expect(url.origin + url.pathname).toBe("https://auth.monday.com/oauth2/authorize");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ client_id: "monday-client", code_challenge: challenge, code_challenge_method: "S256", force_install_if_needed: "true", state: "s-2" });
    // Without a scope, monday.com grants what the app is configured for.
    expect(url.searchParams.has("scope")).toBe(false);
    expect(() => authorizeUrl("monday", MONDAY_APP, { redirectUri: "x", state: "s" })).toThrow(/PKCE/);
  });

  it("exchanges the code: Jira's tokens say how long they last, monday.com's in the token itself", async () => {
    const jira = tokenEndpoint(() => ({ body: { access_token: "a-1", refresh_token: "r-1", expires_in: 3600, scope: "read:jira-work" } }));
    const before = Date.now();
    const t = await exchangeCode("jira", JIRA_APP, { code: "c-1", redirectUri: "http://cb" }, jira.fetch);
    expect(jira.sent[0]).toEqual({ url: "https://auth.atlassian.com/oauth/token", body: { grant_type: "authorization_code", client_id: "jira-client", client_secret: "jira-secret", code: "c-1", redirect_uri: "http://cb" } });
    expect(t).toMatchObject({ accessToken: "a-1", refreshToken: "r-1" });
    expect(t.expiresAt! - before).toBeGreaterThanOrEqual(3600_000 - 1000);

    const exp = Math.floor(Date.now() / 1000) + 1800;
    const access = jwt({ exp }, "irrelevant");
    const monday = tokenEndpoint(() => ({ body: { access_token: access, refresh_token: "mr-1", token_type: "Bearer" } }));
    const m = await exchangeCode("monday", MONDAY_APP, { code: "c-2", redirectUri: "http://cb", codeVerifier: "v-1" }, monday.fetch);
    expect(monday.sent[0].url).toBe("https://auth.monday.com/oauth_ms/oauth/token");
    expect(monday.sent[0].body).toMatchObject({ grant_type: "authorization_code", code_verifier: "v-1", client_secret: "monday-secret" });
    expect(m).toEqual({ accessToken: access, refreshToken: "mr-1", expiresAt: exp * 1000 });

    const refused = tokenEndpoint(() => ({ status: 403, body: { error: "invalid_grant", error_description: "Invalid authorization code" } }));
    await expect(exchangeCode("jira", JIRA_APP, { code: "old", redirectUri: "http://cb" }, refused.fetch)).rejects.toMatchObject({ failure: "auth", message: expect.stringContaining("invalid_grant") });
  });

  it("tells an app's tokens from the test harness's secrets", () => {
    const t: OAuthTokens = { accessToken: "a", refreshToken: "r", expiresAt: 5 };
    expect(readCredential(oauthCredential(t))).toEqual({ kind: "oauth", tokens: t });
    expect(readCredential("client:secret")).toEqual({ kind: "secret", value: "client:secret" });
    expect(readCredential('{"not":"tokens"}')).toEqual({ kind: "secret", value: '{"not":"tokens"}' });
  });
});

describe("a connection's tokens", () => {
  async function connection(tokens: OAuthTokens) {
    const orgId = await seededOrg(db);
    const [c] = await db.insert(pmsConnection).values({ orgId, tool: "jira", tenantId: "cloud-1", name: "acme.atlassian.net", state: "connected" }).returning();
    await db.update(pmsConnection).set({ credential: await sealSecret(null, orgId, c.id, oauthCredential(tokens)) }).where(eq(pmsConnection.id, c.id));
    const stored = async () => readCredential(await openSecret(null, orgId, c.id, (await db.select().from(pmsConnection).where(eq(pmsConnection.id, c.id)))[0].credential!));
    return { c: { id: c.id, orgId, tool: "jira" as const }, stored };
  }
  const expired = { accessToken: "a-old", refreshToken: "r-old", expiresAt: Date.now() - 1000 };

  it("uses a current token as it is, and spends the refresh token once, under the row lock, however many ask at once", async () => {
    const { c, stored } = await connection(expired);
    const endpoint = tokenEndpoint((body, n) => (body.refresh_token === "r-old" && n === 1 ? { body: { access_token: "a-new", refresh_token: "r-new", expires_in: 3600 } } : { status: 403, body: { error: "invalid_grant" } }), 50);
    const deps = { keys: null, oauth: { jira: JIRA_APP }, fetch: endpoint.fetch };
    // Two processes, each with the tokens it read before the refresh.
    const first = new ConnectionTokens(db, c, deps, expired);
    const second = new ConnectionTokens(db, c, deps, expired);
    expect(await Promise.all([first.token(), second.token()])).toEqual(["a-new", "a-new"]);
    expect(endpoint.sent).toHaveLength(1);
    expect(endpoint.sent[0].body).toEqual({ grant_type: "refresh_token", client_id: "jira-client", client_secret: "jira-secret", refresh_token: "r-old" });
    expect(await stored()).toMatchObject({ kind: "oauth", tokens: { accessToken: "a-new", refreshToken: "r-new" } });
    // Fresh now: no further request.
    expect(await first.token()).toBe("a-new");
    expect(endpoint.sent).toHaveLength(1);
  });

  it("renews a token the tool refused, but adopts one another process already stored instead of spending again", async () => {
    const good = { accessToken: "a-1", refreshToken: "r-1", expiresAt: Date.now() + 3600_000 };
    const { c, stored } = await connection(good);
    const endpoint = tokenEndpoint(() => ({ body: { access_token: "a-2", refresh_token: "r-2", expires_in: 3600 } }));
    const deps = { keys: null, oauth: { jira: JIRA_APP }, fetch: endpoint.fetch };
    const stale = new ConnectionTokens(db, c, deps, { ...good, accessToken: "a-0" });
    // Its token was refused, but the row already holds a newer, current one.
    expect(await stale.renew()).toBe("a-1");
    expect(endpoint.sent).toHaveLength(0);
    // Refused again, with the stored one: now it refreshes.
    expect(await stale.renew()).toBe("a-2");
    expect(endpoint.sent).toHaveLength(1);
    expect(await stored()).toMatchObject({ tokens: { refreshToken: "r-2" } });
  });

  it("keeps a refresh made during a caller's transaction that then fails, and is not held up by that transaction's rows", async () => {
    const { c, stored } = await connection(expired);
    const endpoint = tokenEndpoint(() => ({ body: { access_token: "a-new", refresh_token: "r-new", expires_in: 3600 } }));
    const tokens = new ConnectionTokens(db, c, { keys: null, oauth: { jira: JIRA_APP }, fetch: endpoint.fetch }, expired);
    // As push mode and project creation run: a transaction that holds a row referencing the connection
    // calls the tool, the call refreshes the tokens, and then the tool refuses and the transaction rolls back.
    const failed = await db
      .transaction(async (tx) => {
        await tx.insert(pmsContainer).values({ orgId: c.orgId, connectionId: c.id, externalId: "10000", name: "Payments" });
        expect(await tokens.token()).toBe("a-new");
        throw new Error("Jira refused the create");
      })
      .catch((e: unknown) => e);
    expect(failed).toMatchObject({ message: "Jira refused the create" });
    // The tool retired r-old when it issued r-new: the row must hold r-new.
    expect(await stored()).toMatchObject({ tokens: { refreshToken: "r-new" } });
  }, 10_000);

  it("fails as the credential's when the authorization has ended, or when the app is not configured, and keeps the tokens", async () => {
    const { c, stored } = await connection(expired);
    const endpoint = tokenEndpoint(() => ({ status: 403, body: { error: "invalid_grant", error_description: "Unknown or invalid refresh token." } }));
    const err = await new ConnectionTokens(db, c, { keys: null, oauth: { jira: JIRA_APP }, fetch: endpoint.fetch }, expired).token().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolError);
    expect(err).toMatchObject({ failure: "auth", message: expect.stringContaining("reconnect") });
    expect(await stored()).toMatchObject({ tokens: { refreshToken: "r-old" } });
    await expect(new ConnectionTokens(db, c, { keys: null, oauth: {}, fetch: endpoint.fetch }, expired).token()).rejects.toMatchObject({ failure: "auth", message: expect.stringContaining("AMBIENT_JIRA_CLIENT_ID") });
  });
});

describe("deliveries from the app's Jira webhook", () => {
  const body = JSON.stringify({ webhookEvent: "jira:issue_updated", timestamp: 1, issue: { id: "10101", key: "KAN-1", self: "https://api.atlassian.com/ex/jira/c/rest/api/3/issue/10101", fields: { summary: "Fix it", project: { id: "10001", key: "KAN" }, status: { name: "Done", statusCategory: { key: "done" } } } } });
  const delivery = (headers: Record<string, string>) => ({ headers: { "x-atlassian-webhook-identifier": "d-1", ...headers }, url: new URL("https://hooks.example/api/v1/integrations/c"), rawBody: body });
  const now = new Date("2026-10-15T12:00:00Z");
  const exp = Math.floor(now.getTime() / 1000) + 300;

  it("accepts a token signed with the app's client secret, and refuses one signed otherwise, expired, or unsigned", () => {
    const ok = checkDelivery("jira", delivery({ authorization: `Bearer ${jwt({ exp }, "jira-secret")}` }), [], "jira-secret", now);
    expect(ok.events).toEqual([expect.objectContaining({ kind: "work_item_changed", item: expect.objectContaining({ reference: "KAN-1", statusCategory: "done" }) })]);
    expect(ok.deliveryId).toBe("d-1");
    expect(() => checkDelivery("jira", delivery({ authorization: `Bearer ${jwt({ exp }, "someone-else")}` }), [], "jira-secret", now)).toThrow(/not signed by Ambiently's Jira app/);
    expect(() => checkDelivery("jira", delivery({ authorization: `Bearer ${jwt({ exp: exp - 3600 }, "jira-secret")}` }), [], "jira-secret", now)).toThrow();
    expect(() => checkDelivery("jira", delivery({ authorization: `Bearer ${jwt({ exp }, "jira-secret")}` }), [], null, now)).toThrow();
    const none = `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.`;
    expect(verifyJwt(none, "jira-secret", now)).toBe(false);
    expect(verifyJwt(jwt({ exp }, "jira-secret", "HS512"), "jira-secret", now)).toBe(false);
  });

  it("still takes an admin webhook's X-Hub-Signature where the app could not register its own", () => {
    const signature = `sha256=${createHmac("sha256", "admin-secret").update(body).digest("hex")}`;
    expect(checkDelivery("jira", delivery({ "x-hub-signature": signature }), ["admin-secret"], "jira-secret", now).events).toHaveLength(1);
    expect(() => checkDelivery("jira", delivery({ "x-hub-signature": signature }), ["other"], "jira-secret", now)).toThrow(/X-Hub-Signature/);
  });
});
