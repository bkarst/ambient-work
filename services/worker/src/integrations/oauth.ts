// Connecting through Ambiently's own OAuth apps (spec/pms-integration.md § Connecting a Jira site,
// § Connecting a monday.com account): the authorization URL, the code exchange and the refresh for
// Jira's OAuth 2.0 (3LO) app and monday.com's OAuth 2.1 app, and each connection's tokens. Both tools
// rotate the refresh token on every use, so a connection's tokens are refreshed only under a lock on
// its row: two processes refreshing at once would each spend the same refresh token.
import { createHash, randomBytes } from "node:crypto";
import { pmsConnection, type Db } from "@ambiently/db";
import { eq } from "drizzle-orm";
import { ToolError, type TokenSource } from "./adapter";
import type { IntegrationDeps } from "./deps";
import { send } from "./http";
import { openSecret, sealSecret } from "./secrets";

export type OAuthTool = "jira" | "monday";

/** The root database, which a transaction (with its `rollback`) is not: what refreshing tokens needs. */
export type RootDb = Db & { rollback?: never };

/** An OAuth app Ambiently registered with the tool: what the code exchange and every refresh need. */
export interface OAuthApp {
  clientId: string;
  clientSecret: string;
}
export type OAuthApps = Partial<Record<OAuthTool, OAuthApp | null>>;

export interface OAuthTokens {
  accessToken: string;
  refreshToken: string | null;
  /** Epoch milliseconds; null when the tool did not say. */
  expiresAt: number | null;
}

/** What each tool's app asks for and where. */
export const OAUTH_PROVIDERS: Record<OAuthTool, { authorize: string; token: string; scopes: string | null; pkce: boolean }> = {
  jira: {
    authorize: "https://auth.atlassian.com/authorize",
    token: "https://auth.atlassian.com/oauth/token",
    // Read issues and projects, write remote links (and push mode's issues), register webhooks, create a
    // project for a new repository (which also needs the person authorizing to be a Jira admin), keep a refresh token.
    scopes: "read:jira-work write:jira-work read:jira-user manage:jira-webhook manage:jira-configuration offline_access",
    pkce: false,
  },
  monday: {
    authorize: "https://auth.monday.com/oauth2/authorize",
    // OAuth 2.1, which replaced the legacy flow and its tokens that never expired.
    token: "https://auth.monday.com/oauth_ms/oauth/token",
    // Without a scope parameter, monday.com grants the scopes configured on the app.
    scopes: null,
    pkce: true,
  },
};

/** A tokens' refresh is due this long before they run out. */
const EARLY_MS = 60_000;

/** PKCE's verifier and its S256 challenge (RFC 7636), for monday.com's flow. */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

/** Where the admin's browser goes to authorize the app. */
export function authorizeUrl(tool: OAuthTool, app: OAuthApp, o: { redirectUri: string; state: string; codeChallenge?: string | null }): string {
  const p = OAUTH_PROVIDERS[tool];
  const q = new URLSearchParams({ client_id: app.clientId, redirect_uri: o.redirectUri, state: o.state, response_type: "code" });
  if (tool === "jira") {
    q.set("audience", "api.atlassian.com");
    q.set("prompt", "consent");
  }
  if (p.scopes) q.set("scope", p.scopes);
  if (p.pkce) {
    if (!o.codeChallenge) throw new Error(`${tool}'s authorization needs a PKCE challenge`);
    q.set("code_challenge", o.codeChallenge);
    q.set("code_challenge_method", "S256");
    // An account that has not installed the app is sent to install it first, then back here.
    q.set("force_install_if_needed", "true");
  }
  return `${p.authorize}?${q.toString()}`;
}

/** The access token's expiry, from the `exp` claim when the token is a JWT (monday.com's are). */
function jwtExpiry(token: string): number | null {
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const exp = (JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as { exp?: unknown }).exp;
    return typeof exp === "number" ? exp * 1000 : null;
  } catch {
    return null;
  }
}

async function tokenRequest(tool: OAuthTool, body: Record<string, string>, fetcher: typeof fetch, refusal: string): Promise<OAuthTokens & { refreshToken: string | null }> {
  const res = await send(fetcher, OAUTH_PROVIDERS[tool].token, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
  const out = (await res.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string; error_description?: string };
  if (!res.ok || !out.access_token) {
    const why = `${out.error ?? res.status}${out.error_description ? ` (${out.error_description})` : ""}`;
    throw new ToolError(res.status >= 500 ? "unavailable" : "auth", `${refusal}: ${why}`);
  }
  const expiresAt = typeof out.expires_in === "number" ? Date.now() + out.expires_in * 1000 : jwtExpiry(out.access_token);
  return { accessToken: out.access_token, refreshToken: out.refresh_token ?? null, expiresAt };
}

/** Exchanges the code the tool sent back for tokens. */
export function exchangeCode(tool: OAuthTool, app: OAuthApp, o: { code: string; redirectUri: string; codeVerifier?: string | null }, fetcher: typeof fetch = fetch): Promise<OAuthTokens> {
  return tokenRequest(
    tool,
    { grant_type: "authorization_code", client_id: app.clientId, client_secret: app.clientSecret, code: o.code, redirect_uri: o.redirectUri, ...(o.codeVerifier ? { code_verifier: o.codeVerifier } : {}) },
    fetcher,
    `${tool === "jira" ? "Atlassian" : "monday.com"} refused the authorization`,
  );
}

/** Spends a refresh token for new tokens. The tool replaces the refresh token; the one spent stops working. */
export async function refreshTokens(tool: OAuthTool, app: OAuthApp, refreshToken: string, fetcher: typeof fetch = fetch): Promise<OAuthTokens> {
  const next = await tokenRequest(
    tool,
    { grant_type: "refresh_token", client_id: app.clientId, client_secret: app.clientSecret, refresh_token: refreshToken },
    fetcher,
    "the authorization has ended (reconnect the tool)",
  );
  return { ...next, refreshToken: next.refreshToken ?? refreshToken };
}

/** A connection's stored credential: an OAuth app's tokens, or (for the test harness and captures) a service account's or a personal token. */
export type StoredCredential = { kind: "oauth"; tokens: OAuthTokens } | { kind: "secret"; value: string };

export function readCredential(plain: string): StoredCredential {
  if (plain.startsWith("{")) {
    try {
      const v = JSON.parse(plain) as { kind?: string; accessToken?: string; refreshToken?: string | null; expiresAt?: number | null };
      if (v.kind === "oauth" && typeof v.accessToken === "string") return { kind: "oauth", tokens: { accessToken: v.accessToken, refreshToken: v.refreshToken ?? null, expiresAt: v.expiresAt ?? null } };
    } catch {
      // not JSON: an ordinary secret
    }
  }
  return { kind: "secret", value: plain };
}

export const oauthCredential = (t: OAuthTokens): string => JSON.stringify({ kind: "oauth", ...t });

const fresh = (t: OAuthTokens, now = Date.now()) => t.expiresAt === null || t.expiresAt - EARLY_MS > now;

/**
 * A connection's OAuth tokens. A current access token is used as it is; one about to run out, or
 * one the tool refused, is refreshed under a lock on the connection's row, and the new tokens are
 * sealed back into it before anything else can read them. A process that waited for the lock finds
 * the tokens another one just stored and uses those instead of spending the refresh token again.
 *
 * The refresh commits on its own, on the root database: inside a caller's transaction, a rollback
 * after the refresh would restore the refresh token the tool just retired, and the connection would
 * fail until someone reconnected it. Hence `RootDb`, which a transaction is not. The row is locked
 * `for no key update`, which a transaction that only references the connection (a new work item or
 * container) does not block.
 */
export class ConnectionTokens implements TokenSource {
  readonly kind = "oauth" as const;
  constructor(
    private readonly db: RootDb,
    private readonly connection: { id: string; orgId: string; tool: OAuthTool },
    private readonly deps: Pick<IntegrationDeps, "keys" | "oauth" | "fetch">,
    private current: OAuthTokens,
  ) {}

  async token(): Promise<string> {
    return fresh(this.current) ? this.current.accessToken : this.refresh(false);
  }

  async renew(): Promise<string> {
    return this.refresh(true);
  }

  private async refresh(refused: boolean): Promise<string> {
    const { id, orgId, tool } = this.connection;
    const app = this.deps.oauth?.[tool];
    if (!app) throw new ToolError("auth", `the ${tool} app is not configured here: set AMBIENT_${tool.toUpperCase()}_CLIENT_ID and AMBIENT_${tool.toUpperCase()}_CLIENT_SECRET`);
    return this.db.transaction(async (tx) => {
      const [row] = await tx.select({ credential: pmsConnection.credential }).from(pmsConnection).where(eq(pmsConnection.id, id)).for("no key update");
      if (!row?.credential) throw new ToolError("auth", "the connection has no authorization: reconnect it");
      const stored = readCredential(await openSecret(this.deps.keys, orgId, id, row.credential));
      if (stored.kind !== "oauth") throw new ToolError("auth", "the connection's credential is not an app's authorization: reconnect it");
      // Someone else refreshed while this waited, or (not refused) the stored tokens are still good.
      if (fresh(stored.tokens) && (stored.tokens.accessToken !== this.current.accessToken || !refused)) {
        this.current = stored.tokens;
        return stored.tokens.accessToken;
      }
      if (!stored.tokens.refreshToken) throw new ToolError("auth", "the authorization cannot be renewed: reconnect the tool");
      const next = await refreshTokens(tool, app, stored.tokens.refreshToken, this.deps.fetch ?? fetch);
      await tx.update(pmsConnection).set({ credential: await sealSecret(this.deps.keys, orgId, id, oauthCredential(next)) }).where(eq(pmsConnection.id, id));
      this.current = next;
      return next.accessToken;
    });
  }
}
