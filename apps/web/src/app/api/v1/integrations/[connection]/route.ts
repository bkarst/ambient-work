import { notListening } from "@/lib/dashboard-only";
import { receiveDelivery } from "@/lib/integrations";

type Ctx = { params: Promise<{ connection: string }> };

// Jira's admin webhook, monday.com's board webhooks and GitHub's organization webhook post here,
// each connection at its own URL (spec/pms-integration.md § Receiving changes and text from the tools).
export async function POST(request: Request, { params }: Ctx) {
  const refused = notListening();
  if (refused) return refused;
  try {
    return await receiveDelivery((await params).connection, request);
  } catch (err) {
    console.error("[integrations]", err);
    return Response.json({ error: "Internal error" }, { status: 500 });
  }
}
