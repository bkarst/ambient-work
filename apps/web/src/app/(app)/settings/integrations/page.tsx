import Link from "next/link";
import { notFound } from "next/navigation";
import { chooseSiteAction, connectWithOAuthAction, createContainersOffAction, createContainersOnAction, disconnectToolAction, includeExistingReposAction, rotateSecretAction, setContainersAction, switchToPullAction, switchToPushAction } from "@/app/settings-actions";
import { ActionForm, RowAction, SecretForm } from "@/components/settings-form";
import { cell, field, label } from "@/lib/form-styles";
import { TASK_STATUSES } from "@ambiently/db/constants";
import { one, type SearchParams } from "@/lib/params";
import { TOOL_LABEL } from "@/lib/format";
import { connectableTools, integrations, offeredContainers, pushOptions, type IntegrationsSettings } from "@/lib/integration-queries";
import { sitesToChoose } from "@/lib/integration-mutations";
import { AccessError, getViewer } from "@/lib/viewer";

const STATE_LABEL = {
  choosing_site: "Choose the site to connect",
  waiting_for_webhook: "Waiting for the first webhook delivery; polling covers the gap",
  connected: "Connected",
  credential_failed: "The authorization stopped working; syncing is paused until it is reconnected",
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

const STATUS_NAME = { planned: "Planned", in_progress: "In progress", tested: "Tested", completed: "Completed", deployed: "Deployed" } as const;

/**
 * Switching a project or board to push mode (spec: Choosing the mode): what creating there needs,
 * Ambiently's suggestions for it, what leaves Ambiently, and on monday.com the day's calls.
 */
async function PushSwitch({ containerId, issueType }: { containerId: string; issueType?: string }) {
  const viewer = await getViewer();
  let o: Awaited<ReturnType<typeof pushOptions>>;
  try {
    o = await pushOptions(viewer, containerId, issueType);
  } catch (err) {
    if (err instanceof AccessError) notFound();
    return <p role="alert" className="text-attn">Could not read what push mode needs: {err instanceof Error ? err.message : String(err)}</p>;
  }
  const r = o.requirements;
  const kind = o.tool === "jira" ? "issue" : "item";
  const place = o.tool === "jira" ? "project" : "board";
  const unsupported = r.tool === "jira" ? r.requiredFields.filter((f) => f.kind === "unsupported") : [];
  return (
    <section aria-label="Switch to push mode" className="rounded-xl border border-accent bg-surface p-4">
      <h2 className="text-title font-semibold">{TOOL_LABEL[o.tool]} · {o.container.key ? `${o.container.key} ` : ""}{o.container.name}: switch to push mode</h2>
      <p className="mt-1 text-muted">
        In push mode Ambiently creates an {kind} for each agent task that settles (Tested, or quiet for 30 minutes) without one, and keeps its title, description and status current. Tasks that name an existing {kind} are linked to it instead, as now. {TOOL_LABEL[o.tool]} {kind}s people made only ever get the link. Only tasks active after the switch are pushed, and items are created unassigned.
      </p>
      <div role="note" className="mt-3 rounded-md border border-attn bg-raised px-3 py-2 text-body text-ink">
        <p className="font-medium">What leaves Ambiently</p>
        <p className="mt-1 text-muted">Task titles and descriptions are written into {TOOL_LABEL[o.tool]}. They are summaries, never prompts or replies, but everyone who can see the {place} reads them, whatever your teams&rsquo; prompt visibility, and they stay there after Ambiently&rsquo;s retention would have removed them. Private tasks are never pushed.</p>
      </div>
      {o.ties.length ? (
        <p className="mt-3 text-body text-ink">
          Pushes the tasks of {o.ties.map((t) => t.repo).join(", ")}.
          {o.ties.some((t) => t.targetElsewhere) && <span className="text-muted"> {o.ties.filter((t) => t.targetElsewhere).map((t) => t.repo).join(", ")} already {o.ties.filter((t) => t.targetElsewhere).length === 1 ? "pushes" : "push"} elsewhere; change that in the team&rsquo;s settings.</span>}
        </p>
      ) : (
        <p className="mt-3 text-attn">No repository is tied to this {place} yet, so nothing would be pushed. Tie one in its team&rsquo;s settings.</p>
      )}
      {r.tool === "jira" && (
        <form action="/settings/integrations" className="mt-3 flex flex-wrap items-end gap-3">
          <input type="hidden" name="push" value={containerId} />
          <label className={label}>
            Issue type
            <select name="type" defaultValue={r.issueType} className={field}>
              {r.issueTypes.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          </label>
          <button type="submit" className="h-8 rounded-md border border-line bg-surface px-3 text-body text-ink hover:bg-raised">Use this type</button>
        </form>
      )}
      {unsupported.length ? (
        <p role="alert" className="mt-3 text-attn">
          Jira requires {unsupported.map((f) => f.name).join(", ")} on every new {r.tool === "jira" ? r.issueTypes.find((t) => t.id === r.issueType)?.name : ""} issue, and Ambiently cannot fill {unsupported.length === 1 ? "it" : "them"} in. Give {unsupported.length === 1 ? "it" : "them"} a default in Jira, or choose another issue type.
        </p>
      ) : (
        <ActionForm action={switchToPushAction.bind(null, containerId)} submit="Switch to push mode" primary className="mt-3 flex flex-col gap-3">
          {r.tool === "jira" && (
            <>
              <input type="hidden" name="issueType" value={r.issueType} />
              {r.requiredFields.length > 0 && <p className="text-meta text-muted">The project requires these on every new issue. Ambiently uses the same value for each.</p>}
              {r.requiredFields.map((f) => (
                <label key={f.id} className={label}>
                  {f.name}
                  {f.kind === "option" ? (
                    <select name={`required:${f.id}`} required defaultValue="" className={field}>
                      <option value="" disabled>Choose…</option>
                      {f.options!.map((v) => <option key={v.id} value={v.id}>{v.value}</option>)}
                    </select>
                  ) : (
                    <input name={`required:${f.id}`} required maxLength={2000} className={field} />
                  )}
                </label>
              ))}
            </>
          )}
          {r.tool === "monday" && (
            <>
              <label className={label}>
                Group for new items
                <select name="groupId" defaultValue={r.groupId ?? ""} className={field}>
                  {r.groups.map((g) => <option key={g.id} value={g.id}>{g.title}</option>)}
                </select>
              </label>
              <input type="hidden" name="statusMapShown" value="1" />
              {o.container.hasStatusColumn ? (
                <fieldset className="flex flex-col gap-2">
                  <legend className="text-meta text-muted">The status label for each of Ambiently&rsquo;s statuses</legend>
                  {TASK_STATUSES.map((st) => (
                    <label key={st} className="flex items-center gap-3 text-body text-ink">
                      <span className="w-28">{STATUS_NAME[st]}</span>
                      <select name={`status:${st}`} defaultValue={r.statusMap[st] ?? ""} className={cell}>
                        <option value="">Leave the status alone</option>
                        {r.statusLabels.map((l) => <option key={l} value={l}>{l}</option>)}
                      </select>
                    </label>
                  ))}
                </fieldset>
              ) : (
                <p className="text-meta text-muted">The board has no status column chosen, so statuses are not written.</p>
              )}
              <label className={label}>
                Description column
                <select name="descriptionField" defaultValue={r.longTextColumns[0]?.id ?? ""} className={field}>
                  <option value="">None: descriptions are not written</option>
                  {r.longTextColumns.map((col) => <option key={col.id} value={col.id}>{col.title}</option>)}
                </select>
              </label>
              {o.estimate && (
                <p className={`text-meta ${o.estimate.callsPerDay > o.estimate.cap / 2 ? "text-attn" : "text-muted"}`}>
                  From the last 30 days, about {o.estimate.tasksPerDay < 1 ? "less than one task" : `${Math.round(o.estimate.tasksPerDay)} tasks`} a day would be pushed: about {o.estimate.callsPerDay} of the account&rsquo;s {o.estimate.cap.toLocaleString("en-US")} monday.com calls a day.
                  {o.estimate.callsPerDay > o.estimate.cap / 2 && " That is more than half of them; links and updates may then wait for the next day."}
                </p>
              )}
            </>
          )}
          <label className="flex items-start gap-2 text-body text-ink">
            <input type="checkbox" name="acknowledged" required className="mt-1" />
            <span>I understand that task titles and descriptions will be written into {TOOL_LABEL[o.tool]}, where everyone who can see this {place} can read them.</span>
          </label>
        </ActionForm>
      )}
      <p className="mt-2 text-meta"><Link href="/settings/integrations" className="text-accent hover:underline">Cancel</Link></p>
    </section>
  );
}

/**
 * A project (Jira) or board (monday.com) for each repository, the way Ambiently gives each one a
 * board of its own (spec: Projects and boards for each repository), each starting in push mode.
 */
function CreateForRepos({ c }: { c: IntegrationsSettings[number] }) {
  const what = c.tool === "jira" ? "project" : "board";
  const setting = c.settings.createProjects;
  return (
    <details className="mt-3 text-body" open={!!setting}>
      <summary className="cursor-pointer select-none text-accent">A {what} for each repository{setting ? ": on" : ""}</summary>
      {setting ? (
        <div className="mt-1 flex flex-col gap-2 text-muted">
          <p>
            On since {new Date(setting.since).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}: each repository Ambiently maps from then on gets its own {c.tool === "jira" ? "team-managed Kanban project, with a key Ambiently picks" : "board, with status, link and description columns"}, in push mode and tied to it.
            {setting.includeExisting ? " Repositories mapped before are included." : ""}
          </p>
          <div className="flex flex-wrap items-center gap-4">
            {!setting.includeExisting && c.reposWithout > 0 && (
              <RowAction action={includeExistingReposAction.bind(null, c.id)}>Also create one for the {c.reposWithout} {c.reposWithout === 1 ? "repository" : "repositories"} that have none</RowAction>
            )}
            <RowAction action={createContainersOffAction.bind(null, c.id)}>Turn off</RowAction>
          </div>
        </div>
      ) : (
        <div className="mt-1 text-muted">
          <p>
            Each repository Ambiently maps from now on gets its own {c.tool === "jira" ? "team-managed Kanban Jira project, with a key Ambiently picks so that it never matches a board's prefix, led by the person who connected Jira" : "monday.com board, with status, link and description columns"}. It is tied to the repository and starts in push mode.
            {c.tool === "jira" ? " The person who connected Jira must be a Jira administrator." : ""}
          </p>
          <ActionForm action={createContainersOnAction.bind(null, c.id)} submit="Turn on" className="mt-2 flex flex-col gap-2">
            <label className="flex items-start gap-2 text-body text-ink">
              <input type="checkbox" name="acknowledged" required className="mt-1" />
              <span>I understand that task titles and descriptions will be written into each new {what}, where everyone who can see it can read them.</span>
            </label>
          </ActionForm>
        </div>
      )}
    </details>
  );
}

/** Shown in place of a tool's connect button until its OAuth app is configured. */
function AppMissing({ tool, callback }: { tool: "jira" | "monday"; callback: string }) {
  const env = tool.toUpperCase();
  return (
    <p className="text-meta text-muted">
      Ambiently&rsquo;s {TOOL_LABEL[tool]} app is not configured on this deployment. Set <code className="font-mono">AMBIENT_{env}_CLIENT_ID</code> and <code className="font-mono">AMBIENT_{env}_CLIENT_SECRET</code> in <code className="font-mono">.env</code>, with <code className="font-mono break-all">{callback}</code> registered on the app as its callback URL, then restart the dashboard and the worker.
    </p>
  );
}

/** An authorization that reaches several Jira sites: the admin picks the one to connect. */
async function SitePicker({ connectionId }: { connectionId: string }) {
  const viewer = await getViewer();
  let sites: Awaited<ReturnType<typeof sitesToChoose>>;
  try {
    sites = await sitesToChoose(viewer, connectionId);
  } catch (err) {
    return <p className="text-attn">Could not list the Jira sites: {err instanceof Error ? err.message : String(err)}</p>;
  }
  return (
    <section aria-label="Choose a Jira site" className="rounded-xl border border-accent bg-surface p-4">
      <h2 className="text-title font-semibold">Which Jira site should Ambiently connect to?</h2>
      <p className="mb-3 mt-1 text-muted">Your Atlassian account granted Ambiently&rsquo;s app {sites.length} sites. Each connection holds one; connect another one afterwards the same way.</p>
      <ul className="flex flex-col gap-2">
        {sites.map((s) => (
          <li key={s.id} className="flex flex-wrap items-center gap-3">
            <RowAction action={chooseSiteAction.bind(null, connectionId, s.id)}>Connect {s.host}</RowAction>
            {s.name !== s.host && <span className="text-meta text-muted">{s.name}</span>}
          </li>
        ))}
      </ul>
      <div className="mt-3 border-t border-line pt-3">
        <RowAction action={disconnectToolAction.bind(null, connectionId, false)}>Cancel</RowAction>
      </div>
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
            <li key={k.id} className="flex items-center justify-between gap-3 py-1.5 text-body">
              <span className="text-ink">
                {k.key ? <span className="font-mono text-meta text-muted">{k.key} </span> : null}{k.name}
                {k.createdForRepo && <span className="ml-2 text-meta text-muted">created for {k.createdForRepo}</span>}
              </span>
              <span className="flex items-center gap-3 text-meta text-muted">
                <span>{k.mode === "push" ? "Push mode: creates items for new agent work" : "Pull mode"}{k.state === "unreachable" ? " · unreachable" : ""}</span>
                {c.tool !== "github" && (k.mode === "push"
                  ? <RowAction action={switchToPullAction.bind(null, k.id)}>Switch back to pull</RowAction>
                  : <Link href={`/settings/integrations?push=${k.id}`} className="text-accent hover:underline">Switch to push mode</Link>)}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-1 text-meta text-muted">Nothing connected yet. <Link href={`/settings/integrations?pick=${c.id}`} className="text-accent hover:underline">Pick what to connect.</Link></p>
      )}
      {c.containers.length > 0 && (
        <p className="mt-1 text-meta text-muted"><Link href={`/settings/integrations?pick=${c.id}`} className="text-accent hover:underline">Connect more</Link></p>
      )}

      {c.tool !== "github" && <CreateForRepos c={c} />}

      {c.tool === "jira" && c.containers.some((k) => k.webhooks) && (
        <p className="mt-3 text-meta text-muted">Ambiently&rsquo;s app registered the webhook for the connected projects and renews it daily.</p>
      )}
      {(c.tool === "github" || (c.tool === "jira" && c.containers.length > 0 && !c.containers.some((k) => k.webhooks))) && (
        <details className="mt-3 text-body">
          <summary className="cursor-pointer select-none text-accent">Webhook</summary>
          <p className="mt-1 text-muted">
            {c.tool === "jira" ? "Jira did not let Ambiently's app register its webhook, so changes arrive by polling, every few minutes. A Jira admin can create one in Jira's settings instead, filtered to the connected projects, with this URL and secret." : "An organization owner creates an organization webhook with this URL and secret, for issues, pull requests, checks, statuses and deployments."}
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
        <details className="mt-3 text-body" open={failing}>
          <summary className="cursor-pointer select-none text-accent">Reconnect</summary>
          <p className="mt-1 text-muted">Sign in to {TOOL_LABEL[c.tool]} again to renew Ambiently&rsquo;s authorization, for example after it ended or the person who granted it left. It has to reach the same {c.tool === "jira" ? "site" : "account"}.</p>
          <ActionForm action={connectWithOAuthAction} submit={`Reconnect ${TOOL_LABEL[c.tool]}`} className="mt-2 flex flex-wrap items-end gap-3">
            <input type="hidden" name="tool" value={c.tool} />
            <input type="hidden" name="connectionId" value={c.id} />
            {c.tool === "jira" && <input type="hidden" name="site" value={c.name} />}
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
  const error = one(params.error);
  const reconnected = one(params.reconnected);
  const tools = connectableTools(viewer);

  return (
    <>
      <header>
        <h1 className="text-title font-semibold">Integrations</h1>
        <p className="mt-1 text-muted">
          Jira, monday.com and GitHub, on your own accounts. Connecting a tool never changes what Ambiently makes of agent traffic: tasks are linked to the work items people already track, after the fact.
        </p>
      </header>

      {error && <p role="alert" className="rounded-md border border-attn px-3 py-2 text-attn">{error}</p>}
      {reconnected && <p role="status" className="text-muted">Reconnected: the new authorization works and is in place.</p>}
      {connections.filter((c) => c.state === "choosing_site").map((c) => (
        <SitePicker key={c.id} connectionId={c.id} />
      ))}
      {pick && <Picker connectionId={pick} />}
      {one(params.push) && <PushSwitch containerId={one(params.push)!} issueType={one(params.type)} />}

      {connections.filter((c) => c.state !== "choosing_site").map((c) => (
        <Connection key={c.id} c={c} />
      ))}

      <section aria-label="Connect" className="rounded-xl border border-line bg-surface p-4">
        <h2 className="text-title font-semibold">Connect a tool</h2>
        <p className="mb-3 mt-1 text-muted">
          Sign in to Jira or monday.com and allow Ambiently&rsquo;s app to read your projects or boards and write one link on each work item. You choose the site or account on their page, and you can disconnect at any time. GitHub is installed as an app instead, once the relay exists.
        </p>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-2 rounded-lg border border-line p-3">
            <h3 className="font-medium text-ink">Jira</h3>
            {tools.jira.ready ? (
              <ActionForm action={connectWithOAuthAction} submit="Connect Jira" primary>
                <input type="hidden" name="tool" value="jira" />
                <p className="text-meta text-muted">You pick the site on Atlassian&rsquo;s page.</p>
              </ActionForm>
            ) : (
              <AppMissing tool="jira" callback={tools.jira.callback} />
            )}
          </div>
          <div className="flex flex-col gap-2 rounded-lg border border-line p-3">
            <h3 className="font-medium text-ink">monday.com</h3>
            {tools.monday.ready ? (
              <ActionForm action={connectWithOAuthAction} submit="Connect monday.com" primary>
                <input type="hidden" name="tool" value="monday" />
                <p className="text-meta text-muted">An account admin may be asked to install Ambiently&rsquo;s app first.</p>
              </ActionForm>
            ) : (
              <AppMissing tool="monday" callback={tools.monday.callback} />
            )}
          </div>
        </div>
      </section>
    </>
  );
}
