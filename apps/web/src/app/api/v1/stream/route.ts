// Server-sent events for live board updates. Sends only task ids, and only for teams the viewer
// may see; the client refetches through the normal, permission-checked reads.
import { api } from "@/lib/api";
import { subscribe } from "@/lib/live";

export async function GET(request: Request) {
  return api(async (viewer) => {
    const teams = new Set(viewer.teams.map((t) => t.id));
    const encoder = new TextEncoder();
    let cleanup = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (text: string) => {
          try {
            controller.enqueue(encoder.encode(text));
          } catch {
            cleanup();
          }
        };
        const unsubscribe = subscribe((n) => {
          if (n.orgId === viewer.orgId && teams.has(n.teamId)) send(`data: ${JSON.stringify({ taskId: n.taskId, teamId: n.teamId })}\n\n`);
        });
        const ping = setInterval(() => send(": ping\n\n"), 25_000);
        cleanup = () => {
          unsubscribe();
          clearInterval(ping);
        };
        request.signal.addEventListener("abort", () => {
          cleanup();
          try {
            controller.close();
          } catch {
            // already closed
          }
        });
        send(": connected\n\n");
      },
      cancel: () => cleanup(),
    });
    return new Response(stream, {
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive" },
    });
  });
}
