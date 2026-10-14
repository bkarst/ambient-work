import type { TaskStatus } from "@ambiently/db";
import { api } from "@/lib/api";
import { editTask, moveTask, resumeAuto, taskPatchSchema } from "@/lib/mutations";
import { getTaskDetail } from "@/lib/queries";
import { AccessError } from "@/lib/viewer";

type Ctx = { params: Promise<{ key: string }> };

export async function GET(_request: Request, { params }: Ctx) {
  return api(async (viewer) => {
    const task = await getTaskDetail(viewer, (await params).key);
    if (!task) throw new AccessError("Task not found", 404);
    return Response.json({ task });
  });
}

/** `status` moves the card manually and locks it; `auto: true` lifts that lock; other fields edit. */
export async function PATCH(request: Request, { params }: Ctx) {
  return api(async (viewer) => {
    const { key } = await params;
    const { status, auto, ...fields } = (await request.json()) as { status?: TaskStatus; auto?: boolean } & Record<string, unknown>;
    if (Object.keys(fields).length) await editTask(viewer, key, taskPatchSchema.strict().parse(fields));
    if (status) await moveTask(viewer, key, status);
    else if (auto === true) await resumeAuto(viewer, key);
    return Response.json({ task: await getTaskDetail(viewer, key) });
  });
}
