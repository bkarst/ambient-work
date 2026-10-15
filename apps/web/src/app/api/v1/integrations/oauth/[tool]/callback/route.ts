import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { finishOAuth, OAUTH_COOKIE, readPending } from "@/lib/integration-mutations";
import { SettingsError } from "@/lib/settings-mutations";
import { AccessError, getViewer } from "@/lib/viewer";

type Ctx = { params: Promise<{ tool: string }> };

// Where Atlassian and monday.com send the admin's browser back after they authorized Ambiently's app
// (spec/pms-integration.md § Connection lifecycle). Each app registers this URL as its callback. The
// request is matched to the one this browser started (the HttpOnly cookie connectWithOAuthAction
// set), then the connection is made and the admin picks its projects or boards.
export async function GET(request: Request, { params }: Ctx) {
  const { tool } = await params;
  const q = new URL(request.url).searchParams;
  const jar = await cookies();
  const pending = readPending(jar.get(OAUTH_COOKIE)?.value);
  jar.delete(OAUTH_COOKIE);
  let target: string;
  try {
    const out = await finishOAuth(await getViewer(), tool, { code: q.get("code"), state: q.get("state"), error: q.get("error"), errorDescription: q.get("error_description") }, pending);
    target = out.reconnected ? `/settings/integrations?reconnected=${out.connectionId}` : out.choosingSite ? "/settings/integrations" : `/settings/integrations?pick=${out.connectionId}`;
  } catch (err) {
    const known = err instanceof SettingsError || err instanceof AccessError;
    if (!known) console.error("[integrations] oauth callback:", err);
    target = `/settings/integrations?error=${encodeURIComponent(known ? err.message : "Could not connect; the dashboard's log says why")}`;
  }
  redirect(target);
}
