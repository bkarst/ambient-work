// A task's work items (spec/pms-integration.md § Correcting associations: the REST API, with the
// same permissions as the dashboard). GET lists links and suggestions; POST corrects them:
// {"action": "link", "reference": "PAY-142"} or {"action": "link", "workItemId": …},
// {"action": "unlink", "workItemId": …, "reason": "wrong_item", "blockBranch": false},
// {"action": "accept" | "dismiss", "workItemId": …}.
import { z } from "zod";
import { api } from "@/lib/api";
import { acceptTaskWorkItem, dismissTaskWorkItem, linkTaskWorkItem, linkTaskWorkItemByReference, unlinkTaskWorkItem } from "@/lib/mutations";
import { getTaskDetail } from "@/lib/queries";
import { AccessError } from "@/lib/viewer";

type Ctx = { params: Promise<{ key: string }> };

const bodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("link"), workItemId: z.uuid().optional(), reference: z.string().min(1).max(100).optional() }),
  z.object({ action: z.literal("unlink"), workItemId: z.uuid(), reason: z.enum(["wrong_item", "not_tracked", "other"]).optional(), blockBranch: z.boolean().optional() }),
  z.object({ action: z.literal("accept"), workItemId: z.uuid() }),
  z.object({ action: z.literal("dismiss"), workItemId: z.uuid() }),
]);

async function links(viewer: Parameters<Parameters<typeof api>[0]>[0], key: string) {
  const task = await getTaskDetail(viewer, key);
  if (!task) throw new AccessError("Task not found", 404);
  return task.workItems;
}

export async function GET(_request: Request, { params }: Ctx) {
  return api(async (viewer) => Response.json({ workItems: await links(viewer, (await params).key) }));
}

export async function POST(request: Request, { params }: Ctx) {
  return api(async (viewer) => {
    const { key } = await params;
    const body = bodySchema.parse(await request.json());
    switch (body.action) {
      case "link":
        if (body.workItemId) await linkTaskWorkItem(viewer, key, body.workItemId);
        else if (body.reference) await linkTaskWorkItemByReference(viewer, key, body.reference);
        else return Response.json({ error: "Give a workItemId or a reference" }, { status: 400 });
        break;
      case "unlink":
        await unlinkTaskWorkItem(viewer, key, body);
        break;
      case "accept":
        await acceptTaskWorkItem(viewer, key, body.workItemId);
        break;
      case "dismiss":
        await dismissTaskWorkItem(viewer, key, body.workItemId);
        break;
    }
    return Response.json({ workItems: await links(viewer, key) });
  });
}
