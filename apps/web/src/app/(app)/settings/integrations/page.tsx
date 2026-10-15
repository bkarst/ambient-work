import Link from "next/link";
import { notFound } from "next/navigation";
import { connectToolAction, disconnectToolAction, rotateCredentialAction, rotateSecretAction, setContainersAction } from "@/app/settings-actions";
import { ActionForm, RowAction, SecretForm } from "@/components/settings-form";
import { cell, field, label } from "@/lib/form-styles";
import { one, type SearchParams } from "@/lib/params";
import { TOOL_LABEL } from "@/lib/format";
import { integrations, offeredContainers, type IntegrationsSettings } from "@/lib/integration-queries";
import { AccessError, getViewer } from "@/lib/viewer";

const STATE_LABEL = {
  waiting_for_webhook: "Waiting for the first webhook delivery; polling covers the gap",
  connected: "Connected",
  credential_failed: "The credential stopped working; syncing is paused",
  paused: "Paused",
  no_token: "No token from the relay; syncing is paused",
  suspended: "The app is suspended on GitHub",
  uninstalled: "The app was uninstalled on GitHub",
} as const;

function ago(iso: string | null): string {
  if (!iso) return "never";
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86_400)} d ago`;
}

/** The second step of connecting: which of the tool's projects or boards to connect, and for monday.com which columns are which. */
async function Picker({ connectionId }: { connectionId: string }) {
  const viewer = await getViewer();
  let picked: Awaited<ReturnType<typeof offeredContainers>>;
  try {
    picked = await offeredContainers(viewer, connectionId);
  } catch (err) {
    if (err instanceof AccessError) notFound();
    return <p className="text-attn">Could not list the tool&rsquo;s projects or boards: {err instanceof Error ? err.message : String(err)}</p>;
  }
  const { connection, offered } = picked;
  const choosable = offered.filter((k) => !k.connected);
  return (
    <section aria-label="Pick projects or boards" className="rounded-xl border border-accent bg-surface p-4">
      <h2 className="text-title font-semibold">{TOOL_LABEL[connection.tool]} · {connection.name}: what to connect</h2>
      <p className="mb-3 mt-1 text-muted">
        Each {connection.tool === "jira" ? "project" : connection.tool === "monday" ? "board" : "repository"} starts in pull mode: Ambiently links its tasks to the work items people track there and writes back one link with the totals.
        {connection.tool === "monday" && " For each board, say which column holds its status, which its owner, and which link column takes Ambiently's link."}
      </p>
      {choosable.length ? (
        <ActionForm action={setContainersAction.bind(null, connection.id)} submit="Connect the selected" primary>
          <ul className="divide-y divide-line">
            {choosable.map((k) => (
              <li key={k.externalId} className="flex flex-wrap items-center gap-3 py-2">
                <label className="flex min-w-56 flex-1 items-center gap-2 text-body text-ink">
                  <input type="checkbox" name="container" value={k.externalId} defaultChecked />
                  <span>{k.key ? <span className="font-mono text-meta text-muted">{k.key} </span> : null}{k.name}</span>
                </label>
                {k.fields && (
                  <span className="flex flex-wrap gap-2">
                    {(["status", "people", "link"] as const).map((type) => (
                      <select key={type} name={`${type}:${k.externalId}`} aria-label={`${type} column of ${k.name}`} className={cell} defaultValue={k.fields!.find((f) => f.type === type)?.id ?? ""}>
                        <option value="">No {type} column</option>
                        {k.fields!.filter((f) => f.type === type).map((f) => (
                          <option key={f.id} value={f.id}>{f.name}</option>
                        ))}
                      </select>
                    ))}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </ActionForm>
      ) : (
        <p className="text-muted">Everything the tool offers is already connected.</p>
      )}
    </section>
  );
}

function Connection({ c }: { c: IntegrationsSettings[number] }) {
  const failing = c.state === "credential_failed" || c.state === "no_token" || c.state === "suspended" || c.state === "uninstalled";
  return (
    <section aria-label={`${TOOL_LABEL[c.tool]} ${c.name}`} className="rounded-xl border border-line bg-surface p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-title font-semibold">{TOOL_LABEL[c.tool]} · {c.name}</h2>
        <span className={`text-meta ${failing ? "text-attn" : "text-muted"}`}>{STATE_LABEL[c.state]}</span>
      </div>
      <p className="mt-1 text-meta text-muted">
        Connected {ago(c.createdAt)}{c.connectedBy ? ` by ${c.connectedBy}` : ""} · last heard from the tool {ago(c.lastEventAt)} · {c.workItems} work {c.workItems === 1 ? "item" : "items"} on record
        {c.lastError && <span className="text-attn"> · {c.lastError}</span>}
      </p>

      <h3 className="mt-3 text-meta font-medium uppercase tracking-wide text-faint">{c.tool === "jira" ? "Projects" : c.tool === "monday" ? "Boards" : "Repositories"}</h3>
      {c.containers.length ? (
        <ul className="mt-1 divide-y divide-line">
          {c.containers.map((k) => (
            <li key={k.id} className="flex items-center justify-between py-1.5 text-body">
              <span className="text-ink">{k.key ? <span className="font-mono text-meta text-muted">{k.key} </span> : null}{k.name}</span>
              <span className="text-meta text-muted">{k.mode === "push" ? "Push mode" : "Pull mode"}{k.state === "unreachable" ? " · unreachable" : ""}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-1 text-meta text-muted">Nothing connected yet. <Link href={`/settings/integrations?pick=${c.id}`} className="text-accent hover:underline">Pick what to connect.</Link></p>
      )}
      {c.containers.length > 0 && (
        <p className="mt-1 text-meta text-muted"><Link href={`/settings/integrations?pick=${c.id}`} className="text-accent hover:underline">Connect more</Link></p>
      )}

      {c.tool !== "monday" && (
        <details className="mt-3 text-body">
          <summary className="cursor-pointer select-none text-accent">Webhook</summary>
          <p className="mt-1 text-muted">
            {c.tool === "jira" ? "A Jira admin creates a webhook in Jira's settings, filtered to the connected projects, with this URL and secret." : "An organization owner creates an organization webhook with this URL and secret, for issues, pull requests, checks, statuses and deployments."}
          </p>
          <dl className="mt-2 grid grid-cols-[5rem_1fr] gap-x-3 gap-y-1 font-mono text-meta">
            <dt className="text-muted">URL</dt>
            <dd className="break-all text-ink">{c.webhookUrl}</dd>
            <dt className="text-muted">Secret</dt>
            <dd className="text-ink">{c.secretStored ? "Set. It was shown once; rotate to get a new one." : "Not set"}</dd>
          </dl>
          <div className="mt-2">
            <SecretForm action={rotateSecretAction.bind(null, c.id)} submit="Rotate the secret" pendingLabel="Rotating…" copyLabel="Copy secret" />
          </div>
        </details>
      )}
      {c.tool === "monday" && <p className="mt-3 text-meta text-muted">Webhooks on each board are created by Ambiently; the URL carries a secret of its own.</p>}

      {c.tool !== "github" && (
        <details className="mt-3 text-body">
          <summary className="cursor-pointer select-none text-accent">Rotate the credential</summary>
          <ActionForm action={rotateCredentialAction.bind(null, c.id)} submit="Test and replace" className="mt-2 flex flex-wrap items-end gap-3">
            <label className={`${label} min-w-64 flex-1`}>
              {c.tool === "jira" ? "Client ID and secret, as id:secret" : "API token"}
              <input name="credential" required autoComplete="off" className={`${field} font-mono`} />
            </label>
          </ActionForm>
        </details>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-4 border-t border-line pt-3">
        <RowAction action={disconnectToolAction.bind(null, c.id, true)}>Disconnect and remove Ambiently&rsquo;s links from the tool</RowAction>
        <RowAction action={disconnectToolAction.bind(null, c.id, false)}>Disconnect, leaving the links</RowAction>
      </div>
    </section>
  );
}

export default async function IntegrationsPage({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  const viewer = await getViewer();
  let connections: IntegrationsSettings;
  try {
    connections = await integrations(viewer);
  } catch (err) {
    if (err instanceof AccessError) notFound();
    throw err;
  }
  const pick = one(params.pick);

  return (
    <>
      <header>
        <h1 className="text-title font-semibold">Integrations</h1>
        <p className="mt-1 text-muted">
          Jira, monday.com and GitHub, on your own accounts. Connecting a tool never changes what Ambiently makes of agent traffic: tasks are linked to the work items people already track, after the fact.
        </p>
      </header>

      {pick && <Picker connectionId={pick} />}

      {connections.map((c) => (
        <Connection key={c.id} c={c} />
      ))}

      <section aria-label="Connect" className="rounded-xl border border-line bg-surface p-4">
        <h2 className="text-title font-semibold">Connect a tool</h2>
        <p className="mb-3 mt-1 text-muted">
          Jira: a service account&rsquo;s OAuth 2.0 client credentials, as <code className="font-mono">id:secret</code>. monday.com: a service user&rsquo;s or a dedicated member&rsquo;s API token. GitHub is installed as an app instead, once the relay exists.
          The credential is tested before anything is kept, and never shown again.
        </p>
        <SecretForm action={connectToolAction} submit="Test and connect" pendingLabel="Testing…" copyLabel="Copy URL and secret">
          <div className="grid gap-3 sm:grid-cols-[10rem_1fr_1fr] sm:items-end">
          <label className={label}>
            Tool
            <select name="tool" defaultValue="jira" className={field}>
              <option value="jira">Jira</option>
              <option value="monday">monday.com</option>
            </select>
          </label>
          <label className={label}>
            Site or account
            <input name="name" required maxLength={200} placeholder="acme.atlassian.net" className={field} />
          </label>
          <label className={label}>
            Credential
            <input name="credential" required autoComplete="off" className={`${field} font-mono`} />
          </label>
          </div>
        </SecretForm>
      </section>
    </>
  );
}
