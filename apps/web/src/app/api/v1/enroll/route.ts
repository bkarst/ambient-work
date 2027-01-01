import { ZodError } from "zod";
import { notListening } from "@/lib/dashboard-only";
import { enroll, enrollmentStatus, EnrollError, hasEnrollmentToken } from "@/lib/enrollment";

// The install command's two calls. They are made from a terminal, before the person has ever
// signed in to the dashboard, so the org's enrollment token stands in for a session.

async function guarded(request: Request, work: () => Promise<unknown>): Promise<Response> {
  if (!hasEnrollmentToken(request)) return Response.json({ error: "The enrollment token is missing or wrong" }, { status: 401 });
  try {
    return Response.json(await work());
  } catch (err) {
    if (err instanceof EnrollError) return Response.json({ error: err.message }, { status: err.status });
    if (err instanceof ZodError || err instanceof SyntaxError) return Response.json({ error: "Invalid request" }, { status: 400 });
    console.error("[enroll]", err);
    return Response.json({ error: "Internal error" }, { status: 500 });
  }
}

/** Ties provider accounts to a person. Body: `{ email, name?, accounts: [{ provider, accountId }], hooks?: { machine } }`; `accounts` may be empty when `hooks` asks for a hook token. */
export async function POST(request: Request) {
  const refused = notListening();
  if (refused) return refused;
  return guarded(request, async () => ({ ...(await enroll(await request.json())), board: new URL("/board", request.url).toString() }));
}

/** What the router has seen from one account: `?provider=anthropic&accountId=…`. */
export async function GET(request: Request) {
  const q = new URL(request.url).searchParams;
  return guarded(request, () => enrollmentStatus({ provider: q.get("provider") as "anthropic", accountId: q.get("accountId") ?? "" }));
}
