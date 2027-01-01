import { ZodError } from "zod";
import { notListening } from "@/lib/dashboard-only";
import { hookSender, ingestHookEvents } from "@/lib/hooks";

// The install command's hook forwarder posts here: events from sessions the router never sees, such
// as Claude Code's remote control, and every Cursor session. Body: `{ events: [{ id, kind, harness, sessionId, at, data }] }`.
export async function POST(request: Request) {
  const refused = notListening();
  if (refused) return refused;
  const sender = await hookSender(request);
  if (!sender) return Response.json({ error: "The hook token is missing, revoked or wrong" }, { status: 401 });
  try {
    return Response.json(await ingestHookEvents(sender, await request.json()));
  } catch (err) {
    if (err instanceof ZodError || err instanceof SyntaxError) return Response.json({ error: "Invalid request" }, { status: 400 });
    console.error("[hooks]", err);
    return Response.json({ error: "Internal error" }, { status: 500 });
  }
}
