import { dashboardOnly } from "@/lib/dashboard-only";
import { routerUrl } from "@/lib/enrollment";

// The one-line install: `curl -fsSL <dashboard>/install | sh -s -- --token <enrollment token>`.
// This is the small shell script that line runs. It carries no secret: the token is passed by
// whoever runs it, and the real work is in connect.py, which it downloads and hands over to.
export async function GET(request: Request) {
  // Refused here, before connect.py changes any agent's settings. It is a script all the same, since sh reads it.
  if (dashboardOnly()) return script(`#!/bin/sh\necho "This dashboard is not connecting machines: it runs on its own (AMBIENT_DASHBOARD_ONLY). Nothing was changed." >&2\nexit 1\n`);
  const dashboard = (process.env.AMBIENT_DASHBOARD_URL || new URL(request.url).origin).replace(/\/+$/, "");
  return script(`#!/bin/sh
# Ambiently: connects the coding agents on this machine (Claude Code, Codex, OpenCode) to the router,
# and Cursor through its hooks.
# Read what it does before running it: ${dashboard}/install/connect.py
set -eu
command -v python3 >/dev/null 2>&1 || { echo "This needs Python 3, which was not found on this machine." >&2; exit 1; }
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
curl -fsSL "${dashboard}/install/connect.py" -o "$tmp/connect.py"
python3 "$tmp/connect.py" --router "${routerUrl()}" --dashboard "${dashboard}" "$@"
`);
}

const script = (text: string) => new Response(text, { headers: { "content-type": "text/x-shellscript; charset=utf-8", "cache-control": "no-store" } });
