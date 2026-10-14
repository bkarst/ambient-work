// REST API v1 (spec § APIs): list and plan tasks, with the same permissions as the dashboard.
import { TASK_STATUSES, type Harness, type TaskStatus } from "@ambiently/db";
import { api } from "@/lib/api";
import { planTask } from "@/lib/mutations";
import { getTaskDetail, listTasks } from "@/lib/queries";
import { AccessError } from "@/lib/viewer";

export async function GET(request: Request) {
  return api(async (viewer) => {
    const q = new URL(request.url).searchParams;
    const prefix = q.get("team")?.toUpperCase();
    const team = prefix ? viewer.teams.find((t) => t.keyPrefix === prefix) : undefined;
    if (prefix && !team) throw new AccessError("Team not found", 404);
    const status = q.get("status") as TaskStatus | null;
    if (status && !TASK_STATUSES.includes(status)) throw new AccessError("Unknown status", 404);
    const tasks = await listTasks(viewer, {
      teamId: team?.id,
      scope: q.get("scope") === "mine" ? "mine" : "team",
      assignee: q.get("assignee") ?? undefined,
      repo: q.get("repo") ?? undefined,
      harness: (q.get("harness") as Harness | null) ?? undefined,
      status: status ?? undefined,
      q: q.get("q") ?? undefined,
      includeQuestions: q.get("questions") === "1",
    });
    return Response.json({ tasks });
  });
}

export async function POST(request: Request) {
  return api(async (viewer) => {
    const body = await request.json();
    const team = viewer.teams.find((t) => t.keyPrefix === String(body.team ?? "").toUpperCase());
    if (!team) throw new AccessError("Team not found", 404);
    const key = await planTask(viewer, { ...body, teamId: team.id });
    return Response.json({ task: await getTaskDetail(viewer, key) }, { status: 201 });
  });
}
