// The picker's search: work items a task could be linked to, from the repository's tied containers
// first and then every connected one. `GET /api/v1/work-items?task=PAY-12&q=retry`.
import { api } from "@/lib/api";
import { searchWorkItems } from "@/lib/work-item-queries";

export async function GET(request: Request) {
  return api(async (viewer) => {
    const q = new URL(request.url).searchParams;
    const key = q.get("task");
    if (!key) return Response.json({ error: "Name the task" }, { status: 400 });
    return Response.json({ workItems: await searchWorkItems(viewer, key, q.get("q") ?? "") });
  });
}
