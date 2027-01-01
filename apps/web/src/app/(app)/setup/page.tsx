import type { Metadata } from "next";
import { headers } from "next/headers";
import Link from "next/link";
import { SAMPLE_ORG_ID, versionStatus } from "@ambiently/db/constants";
import { createRouterKeyAction, revokeHookTokenAction, revokeRouterKeyAction } from "@/app/settings-actions";
import { HarnessBadge } from "@/components/bits";
import { CopyButton } from "@/components/panel-controls";
import { RowAction, SecretForm } from "@/components/settings-form";
import { dashboardOnly } from "@/lib/dashboard-only";
import { connections, installCommand } from "@/lib/enrollment";
import { ago } from "@/lib/format";
import { field, label } from "@/lib/form-styles";
import { hookTokens } from "@/lib/hooks";
import { myAgentHealth } from "@/lib/queries";
import { routerKeys } from "@/lib/router-keys";
import { getViewer } from "@/lib/viewer";

export const metadata: Metadata = { title: "Setup" };

const AGENT = { anthropic: "Claude Code", openai: "Codex" } as const;
const VERSION_NOTE = {
  verified: "checked against this release",
  newer: "newer than any release checked; tell an admin if its work looks wrong",
  older: "older than any release checked; update it",
  between: "not a release that was checked",
  unknown: "",
} as const;

export default async function SetupPage() {
  const viewer = await getViewer();
  const h = await headers();
  const origin = process.env.AMBIENT_DASHBOARD_URL || `${h.get("x-forwarded-proto") ?? "http"}://${h.get("host")}`;
  const [mine, machines, keys, health] = await Promise.all([connections(viewer.id), hookTokens(viewer.id), routerKeys(viewer.id), myAgentHealth(viewer)]);
  const [command, hooksCommand] = [installCommand(origin), installCommand(origin, { hooksOnly: true })];
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-8 overflow-y-auto px-6 py-6">
      <section aria-label="Your agents">
        <h1 className="text-title font-semibold">Setup</h1>
        <p className="mt-1 text-muted">
          {mine.length
            ? "These agents are connected. Their work shows up on your board under your name."
            : dashboardOnly()
              ? "No agent on your machines is connected."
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
        {health.versions.length > 0 && (
          <>
            <h2 className="mt-5 text-body font-semibold">Agent releases</h2>
            <ul className="mt-2 rounded-xl border border-line bg-surface px-4 py-1">
              {health.versions.map((x) => {
                const status = versionStatus(x.harness, x.version);
                return (
                  <li key={`${x.harness}:${x.version}`} className="flex items-center gap-3 border-b border-line py-2 last:border-0">
                    <HarnessBadge harness={x.harness} />
                    <span className="font-mono text-meta text-ink">{x.version}</span>
                    <span className={`min-w-0 flex-1 truncate text-meta ${status === "verified" ? "text-muted" : "text-attn"}`}>{VERSION_NOTE[status]}</span>
                    <span className="num text-meta text-faint">last {ago(new Date(x.lastAt).toISOString())}</span>
                  </li>
                );
              })}
            </ul>
          </>
        )}
        {machines.length > 0 && (
          <>
            <h2 className="mt-5 text-body font-semibold">Machines captured through hooks</h2>
            <p className="mt-1 text-meta text-muted">
              Hooks on these machines report the sessions the router never sees: Claude Code left on Anthropic so Remote Control works, and Cursor.
            </p>
            <ul className="mt-2 rounded-xl border border-line bg-surface px-4 py-1">
              {machines.map((m) => (
                <li key={m.id} className="flex items-center gap-3 border-b border-line py-2 last:border-0">
                  <span className="min-w-0 flex-1 truncate text-ink">{m.label}</span>
                  <span className="num text-meta text-muted">{m.lastUsedAt ? `last event ${ago(m.lastUsedAt.toISOString())}` : "nothing sent yet"}</span>
                  <RowAction action={revokeHookTokenAction.bind(null, m.id)}>Revoke</RowAction>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      <section aria-label="Connect a machine" className="rounded-xl border border-line bg-surface p-4">
        <h2 className="text-title font-semibold">Connect a machine</h2>
        {dashboardOnly() ? (
          <p className="mt-1 text-muted">
            This dashboard runs on its own, so there is nothing to connect a machine to. Set <span className="font-mono">AMBIENT_DASHBOARD_ONLY</span> to 0 and start
            the proxy and the worker, and the install command appears here.
          </p>
        ) : viewer.orgId === SAMPLE_ORG_ID ? (
          <p className="mt-1 text-muted">
            Machines connect to an org of your own, not to the sample data. <Link href="/welcome" className="text-accent hover:underline">Set up your org</Link> first,
            and the install command appears here.
          </p>
        ) : command ? (
          <>
            <p className="mb-3 mt-1 text-muted">
              One command, on each machine you work from. It finds Claude Code and Codex, points them at the router, and registers the account each is
              signed in to. Your plan sign-in stays as it is, and keeps paying for your usage. Cursor&apos;s agent works from Cursor&apos;s own servers,
              where the router cannot stand in, so if Cursor is there the command installs its hooks instead: they report your prompts, the commands
              and edits the agent made, and the tokens each turn used.
            </p>
            <pre className="overflow-x-auto rounded-md border border-line bg-raised px-3 py-2 font-mono text-meta text-ink">{command}</pre>
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <CopyButton label="Copy command" text={command} />
              <a href="/install/connect.py" className="text-meta text-accent">Read what it does first</a>
            </div>
            <ul className="mt-4 list-disc space-y-1 pl-5 text-meta text-muted">
              <li>It reads which account each agent is signed in to and your email. It never reads or sends a password, an API key or a login token.</li>
              <li>It changes each agent&apos;s own settings file, backed up first, and <span className="font-mono">connect.py disconnect</span> undoes it.</li>
              <li>Add <span className="font-mono">--wait 120</span> to have it confirm that the router received your first request.</li>
            </ul>
            {command && (
              <div className="mt-4 border-t border-line pt-4">
                <h3 className="text-body font-semibold">Using OpenCode?</h3>
                <p className="mb-3 mt-1 text-muted">
                  OpenCode runs on the org&apos;s provider keys, so it needs a router key of your own: one per machine, shown once. The install command
                  points OpenCode at the router with it, over Responses and Messages only, and adds a small plugin that reports each command&apos;s exit
                  code and the branch you are on.
                </p>
                {health.openCodeChatCalls > 0 && (
                  <p className="mb-3 text-meta text-attn">
                    {health.openCodeChatCalls} of your OpenCode requests this week went over Chat Completions, where OpenCode sends no cache hints and the
                    same work costs several times more. Running the install command switches it to Responses and Messages.
                  </p>
                )}
                {keys.length > 0 && (
                  <ul className="mb-3 rounded-xl border border-line bg-surface px-4 py-1">
                    {keys.map((k) => (
                      <li key={k.id} className="flex items-center gap-3 border-b border-line py-2 last:border-0">
                        <span className="min-w-0 flex-1 truncate text-ink">{k.label}</span>
                        <span className="font-mono text-meta text-muted">{k.prefix}</span>
                        <span className="num text-meta text-muted">{k.lastUsedAt ? `last used ${ago(k.lastUsedAt.toISOString())}` : "not used yet"}</span>
                        <RowAction action={revokeRouterKeyAction.bind(null, k.id)}>Revoke</RowAction>
                      </li>
                    ))}
                  </ul>
                )}
                <SecretForm action={createRouterKeyAction.bind(null, command)} submit="Create a key">
                  <label className={label}>
                    Machine
                    <input name="label" required maxLength={100} placeholder="work laptop" className={field} />
                  </label>
                </SecretForm>
              </div>
            )}
            {hooksCommand && (
              <div className="mt-4 border-t border-line pt-4">
                <h3 className="text-body font-semibold">Using Remote Control?</h3>
                <p className="mb-3 mt-1 text-muted">
                  Claude Code&apos;s Remote Control does not work through the router. This variant leaves Claude Code talking to Anthropic directly and
                  reports your sessions through its hooks instead: prompts, the tools it ran, and the tokens each request used, read from the
                  session&apos;s own record on your machine.
                </p>
                <pre className="overflow-x-auto rounded-md border border-line bg-raised px-3 py-2 font-mono text-meta text-ink">{hooksCommand}</pre>
                <div className="mt-3">
                  <CopyButton label="Copy command" text={hooksCommand} />
                </div>
              </div>
            )}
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
