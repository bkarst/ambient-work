import type { Metadata } from "next";
import { headers } from "next/headers";
import { CopyButton } from "@/components/panel-controls";
import { connections, installCommand } from "@/lib/enrollment";
import { ago } from "@/lib/format";
import { getViewer } from "@/lib/viewer";

export const metadata: Metadata = { title: "Setup" };

const AGENT = { anthropic: "Claude Code", openai: "Codex" } as const;

export default async function SetupPage() {
  const viewer = await getViewer();
  const h = await headers();
  const origin = process.env.AMBIENT_DASHBOARD_URL || `${h.get("x-forwarded-proto") ?? "http"}://${h.get("host")}`;
  const [mine, command] = [await connections(viewer.id), installCommand(origin)];
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-8 overflow-y-auto px-6 py-6">
      <section aria-label="Your agents">
        <h1 className="text-title font-semibold">Setup</h1>
        <p className="mt-1 text-muted">
          {mine.length
            ? "These agents are connected. Their work shows up on your board under your name."
            : "No agent on your machines is connected yet. Run the command below and your next session appears on your board."}
        </p>
        {mine.length > 0 && (
          <ul className="mt-3 rounded-xl border border-line bg-surface px-4 py-1">
            {mine.map((c) => (
              <li key={`${c.provider}:${c.accountId}`} className="flex items-center gap-3 border-b border-line py-2 last:border-0">
                <span className="w-28 shrink-0 text-ink">{AGENT[c.provider]}</span>
                <span className="min-w-0 flex-1 truncate font-mono text-meta text-muted">account {c.accountId.slice(0, 13)}…</span>
                <span className="num text-meta text-muted">
                  {c.lastCallAt ? `${c.calls} requests · last ${ago(new Date(c.lastCallAt).toISOString())}` : "nothing seen yet"}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-label="Connect a machine" className="rounded-xl border border-line bg-surface p-4">
        <h2 className="text-title font-semibold">Connect a machine</h2>
        {command ? (
          <>
            <p className="mb-3 mt-1 text-muted">
              One command, on each machine you work from. It finds Claude Code and Codex, points them at the router, and registers the account each is
              signed in to. Your plan sign-in stays as it is, and keeps paying for your usage.
            </p>
            <pre className="overflow-x-auto rounded-md border border-line bg-raised px-3 py-2 font-mono text-meta text-ink">{command}</pre>
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <CopyButton label="Copy command" text={command} />
              <a href="/install/connect.py" className="text-meta text-accent">Read what it does first</a>
            </div>
            <ul className="mt-4 list-disc space-y-1 pl-5 text-meta text-muted">
              <li>It reads which account each agent is signed in to and your email. It never reads or sends a password, an API key or a login token.</li>
              <li>It changes two files, each backed up first, and <span className="font-mono">connect.py disconnect</span> undoes it.</li>
              <li>Add <span className="font-mono">--wait 120</span> to have it confirm that the router received your first request.</li>
            </ul>
          </>
        ) : (
          <p className="mt-1 text-muted">
            This deployment has no enrollment token, so there is no install command to show. An admin sets <span className="font-mono">AMBIENT_ENROLLMENT_TOKEN</span> on
            the dashboard.
          </p>
        )}
      </section>
    </div>
  );
}
