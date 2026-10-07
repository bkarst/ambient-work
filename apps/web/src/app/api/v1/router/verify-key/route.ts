import { fromRouter, verifyRouterKey } from "@/lib/router-keys";

// The router's auth hook asks here whether a personal router key is good. Only the router may ask:
// it sends the product's system key. Body: `{ key }`.
export async function POST(request: Request) {
  if (!fromRouter(request)) return Response.json({ error: "Only the router may ask" }, { status: 401 });
  let key: unknown;
  try {
    key = ((await request.json()) as { key?: unknown }).key;
  } catch {
    return Response.json({ error: "Invalid request" }, { status: 400 });
  }
  const owner = await verifyRouterKey(key);
  return owner ? Response.json(owner) : Response.json({ error: "Unknown, revoked or disabled" }, { status: 404 });
}
