import { readFile } from "node:fs/promises";
import path from "node:path";

// The install command itself, served as it is in the repository so that anyone can read it first.
export async function GET() {
  const script = await readFile(path.resolve(process.cwd(), "../../installer/connect.py"), "utf8");
  return new Response(script, { headers: { "content-type": "text/x-python; charset=utf-8", "cache-control": "no-store" } });
}
