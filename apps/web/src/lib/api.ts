import "server-only";
import { ZodError } from "zod";
import { AccessError, getViewer, type Viewer } from "./viewer";

/** Runs a REST handler as the current viewer and maps errors to status codes. */
export async function api(handler: (viewer: Viewer) => Promise<Response>): Promise<Response> {
  try {
    return await handler(await getViewer());
  } catch (err) {
    if (err instanceof AccessError) return Response.json({ error: err.message }, { status: err.status });
    if (err instanceof ZodError) return Response.json({ error: "Invalid request", issues: err.issues }, { status: 400 });
    console.error("[api]", err);
    return Response.json({ error: "Internal error" }, { status: 500 });
  }
}
