import Link from "next/link";
import { notFound } from "next/navigation";
import { acceptTieAction, addRepoAction, removeMemberAction, removeRepoAction, reviewUnlinkAction, setMemberAction, setPushTargetAction, tieRepoAction, untieRepoAction, updateTeamAction } from "@/app/settings-actions";
import { OutsideLink } from "@/components/outside-link";
import { ActionForm, RowAction } from "@/components/settings-form";
import { clock, TOOL_LABEL } from "@/lib/format";
import { cell, field, label } from "@/lib/form-styles";
import { reviewLinks } from "@/lib/work-item-queries";
import { teamSettings, type TeamSettings } from "@/lib/settings-queries";

const TIE_SOURCE = { inferred: "learned from references", name: "matched by name", picked: "picked while linking", admin: "set by hand", created: "created by Ambiently for it" } as const;
import { AccessError, getViewer } from "@/lib/viewer";

const VISIBILITY = {
  summaries: "Only summaries are shown; nobody reads raw prompts.",
  owner: "A task's owner can read its prompts.",
  team: "Everyone in the team can read prompts.",
} as const;

/** One sentence on what the team's rules do right now, shown above the form that changes them. */
function summary(t: TeamSettings): string {
  const completed = t.rules.completedOn === "pr_merged" ? "its PR is merged" : "a PR is opened";
  const partial = t.rules.partialTestsReachTested ? "A run of part of the test suite counts as Tested." : "Only a full test run counts as Tested.";
  return `Tasks move to Completed when ${completed}. ${partial} ${VISIBILITY[t.promptVisibility]}`;
}

export default async function TeamSettingsPage({ params }: { params: Promise<{ prefix: string }> }) {
  const { prefix } = await params;
  const viewer = await getViewer();
  let t: TeamSettings;
  try {
    t = await teamSettings(viewer, prefix);
  } catch (err) {
    if (err instanceof AccessError) notFound();
    throw err;
  }
  const review = await reviewLinks(viewer, t.id);

  return (
    <>
      <header>
        <p className="text-meta text-faint">
          <Link href="/settings/teams" className="hover:text-ink">Teams</Link> / {t.keyPrefix}
        </p>
        <h1 className="mt-1 text-title font-semibold">{t.name}</h1>
      </header>

      <section aria-label="Rules" className="rounded-xl border border-line bg-surface p-4">
        <h2 className="text-title font-semibold">Rules</h2>
        <p className="mb-3 mt-1 text-muted">{summary(t)}</p>
        <ActionForm action={updateTeamAction.bind(null, t.id)}>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className={label}>
              Team name
              <input name="name" required maxLength={60} defaultValue={t.name} className={field} />
            </label>
            <label className={label}>
              LiteLLM team ID
              <input name="litellmTeamId" maxLength={200} defaultValue={t.litellmTeamId ?? ""} className={field} />
            </label>
            <label className={label}>
              A task is Completed when
              <select name="completedOn" defaultValue={t.rules.completedOn} className={field}>
                <option value="pr_opened">its work is pushed and a PR is opened</option>
                <option value="pr_merged">its PR is merged</option>
              </select>
            </label>
            <label className={label}>
              Who can read prompts
              <select name="promptVisibility" defaultValue={t.promptVisibility} className={field}>
                <option value="summaries">Nobody: summaries only</option>
                <option value="owner">The task&rsquo;s owner</option>
                <option value="team">The whole team</option>
              </select>
            </label>
          </div>
          <label className="flex items-center gap-2 text-body text-ink">
            <input type="checkbox" name="partialTestsReachTested" defaultChecked={t.rules.partialTestsReachTested} />
            A run limited to part of the test suite counts as Tested
          </label>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className={label}>
              Extra test commands, one pattern per line. pytest, npm test, go test and the like are known already.
              <textarea name="testCommands" rows={3} defaultValue={t.rules.testCommands.join("\n")} placeholder={"^make check\\b"} className={`${field} font-mono`} />
            </label>
            <label className={label}>
              Production deploy commands, one pattern per line. A match that succeeds moves the task to Deployed.
              <textarea name="deployCommands" rows={3} defaultValue={t.rules.deployCommands.join("\n")} placeholder={"^\\./scripts/deploy\\.sh prod"} className={`${field} font-mono`} />
            </label>
          </div>
        </ActionForm>
      </section>

      <section aria-label="Repositories" className="rounded-xl border border-line bg-surface p-4">
        <h2 className="text-title font-semibold">Repositories</h2>
        <p className="mb-3 mt-1 text-muted">
          {t.repos.length
            ? `Work in ${t.repos.length === 1 ? "this repository" : "these repositories"} goes to the ${t.name} team, whoever does it.`
            : `No repository is mapped to ${t.name}, so it only gets the work of people whose default team it is.`}
        </p>
        {t.repos.length > 0 && (
          <ul className="mb-3">
            {t.repos.map((repo) => (
              <li key={repo} className="flex items-center justify-between border-b border-line py-1.5 last:border-0">
                <span className="font-mono text-body text-ink">{repo}</span>
                <RowAction action={removeRepoAction.bind(null, t.id, repo)}>Remove</RowAction>
              </li>
            ))}
          </ul>
        )}
        <ActionForm action={addRepoAction.bind(null, t.id)} submit="Map repository" className="flex flex-wrap items-end gap-3">
          <label className={`${label} min-w-64 flex-1`}>
            Repository
            <input name="repo" required placeholder="owner/name" list="seen-repos" className={`${field} font-mono`} />
            <datalist id="seen-repos">
              {t.suggestedRepos.map((r) => (
                <option key={r} value={r} />
              ))}
            </datalist>
          </label>
        </ActionForm>
        {t.suggestedRepos.length > 0 && (
          <p className="mt-2 text-meta text-muted">Seen in this team&rsquo;s work and not mapped to any team: {t.suggestedRepos.join(", ")}</p>
        )}
      </section>

      {t.containers.length > 0 && (
        <section aria-label="Ties" className="rounded-xl border border-line bg-surface p-4">
          <h2 className="text-title font-semibold">Jira projects, monday.com boards and GitHub repositories</h2>
          <p className="mb-3 mt-1 text-muted">
            Tying a repository to the projects or boards its work is tracked in narrows what its tasks can be linked to. A tie never decides a task&rsquo;s team or board. Ambiently learns ties from the references people write and proposes the rest; accept, add or remove them here.
          </p>
          {t.ties.length ? (
            <ul className="space-y-3">
              {t.ties.map((r) => (
                <li key={r.repo}>
                  <p className="font-mono text-body text-ink">{r.repo}</p>
                  <ul className="mt-1">
                    {r.containers.map((k) => (
                      <li key={k.id} className="flex items-center justify-between border-b border-line py-1.5 text-body last:border-0">
                        <span>
                          <span className="text-ink">{k.key ? <span className="font-mono text-meta text-muted">{k.key} </span> : null}{k.name}</span>
                          <span className="ml-2 text-meta text-muted">{TOOL_LABEL[k.tool]} · {k.state === "proposed" ? "proposed, " : ""}{TIE_SOURCE[k.source]}{k.pushTarget ? " · push target" : ""}</span>
                        </span>
                        <span className="flex items-center gap-2">
                          {k.state === "proposed" && <RowAction action={acceptTieAction.bind(null, t.id, r.repo, k.containerId)}>Accept</RowAction>}
                          {k.state === "active" && k.mode === "push" && !k.pushTarget && <RowAction action={setPushTargetAction.bind(null, t.id, r.repo, k.containerId)}>Make push target</RowAction>}
                          <RowAction action={untieRepoAction.bind(null, t.id, r.repo, k.containerId)}>{k.state === "proposed" ? "Decline" : "Untie"}</RowAction>
                        </span>
                      </li>
                    ))}
                  </ul>
                  <ActionForm action={tieRepoAction.bind(null, t.id, r.repo)} submit="Tie" className="mt-1.5 flex flex-wrap items-end gap-3">
                    <label className={`${label} min-w-64`}>
                      Tie to
                      <select name="containerId" required defaultValue="" className={field}>
                        <option value="" disabled>Choose a project, board or repository…</option>
                        {t.containers.filter((k) => !r.containers.some((x) => x.containerId === k.id && x.state === "active")).map((k) => (
                          <option key={k.id} value={k.id}>{TOOL_LABEL[k.tool]}: {k.key ? `${k.key} ` : ""}{k.name}</option>
                        ))}
                      </select>
                    </label>
                  </ActionForm>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-meta text-muted">Map a repository first; its ties appear here.</p>
          )}
        </section>
      )}

      {review.length > 0 && (
        <section aria-label="Automatic links to review" className="rounded-xl border border-line bg-surface p-4">
          <h2 className="text-title font-semibold">Automatic links, last 7 days</h2>
          <p className="mb-3 mt-1 text-muted">Links the association step made on its own, newest first. A wrong one puts cost on the wrong work item until it is removed.</p>
          <ul>
            {review.map((l) => (
              <li key={`${l.taskKey}:${l.workItemId}`} className="flex flex-wrap items-center gap-3 border-b border-line py-1.5 text-body last:border-0">
                <Link href={`/board?task=${l.taskKey}`} className="font-mono text-meta text-muted hover:text-ink">{l.taskKey}</Link>
                <span className="min-w-0 flex-1 truncate text-ink">{l.taskTitle}</span>
                <span className="text-meta text-muted">→ <OutsideLink href={l.url} className="font-mono hover:underline">{l.reference}</OutsideLink> {l.itemTitle}</span>
                <span className="text-meta text-faint">{l.how} · {clock(l.at)}</span>
                <RowAction action={reviewUnlinkAction.bind(null, l.taskKey, l.workItemId)}>Not this work item</RowAction>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section aria-label="Members" className="rounded-xl border border-line bg-surface p-4">
        <h2 className="text-title font-semibold">Members</h2>
        <p className="mb-3 mt-1 text-muted">Members see this team&rsquo;s board and plan its tasks. Admins also change these settings and edit any task.</p>
        <ul className="mb-3">
          {t.members.map((m) => (
            <li key={m.userId} className="flex items-center gap-3 border-b border-line py-1.5 last:border-0">
              <span className="min-w-0 flex-1 truncate">
                <span className="text-ink">{m.name}</span> <span className="text-meta text-muted">{m.email}{m.disabled ? " · disabled" : ""}</span>
              </span>
              <ActionForm action={setMemberAction.bind(null, t.id)} submit="Set role" className="flex items-center gap-2">
                <input type="hidden" name="userId" value={m.userId} />
                <select name="role" defaultValue={m.role} aria-label={`Role of ${m.name}`} className={cell}>
                  <option value="admin">Admin</option>
                  <option value="member">Member</option>
                  <option value="viewer">Viewer</option>
                </select>
              </ActionForm>
              <RowAction action={removeMemberAction.bind(null, t.id, m.userId)}>Remove</RowAction>
            </li>
          ))}
        </ul>
        {t.candidates.length > 0 ? (
          <ActionForm action={setMemberAction.bind(null, t.id)} submit="Add member" className="flex flex-wrap items-end gap-3">
            <label className={`${label} min-w-56 flex-1`}>
              Person
              <select name="userId" required defaultValue="" className={field}>
                <option value="" disabled>Choose…</option>
                {t.candidates.map((p) => (
                  <option key={p.id} value={p.id}>{p.name} ({p.email})</option>
                ))}
              </select>
            </label>
            <label className={label}>
              Role
              <select name="role" defaultValue="member" className={field}>
                <option value="admin">Admin</option>
                <option value="member">Member</option>
                <option value="viewer">Viewer</option>
              </select>
            </label>
          </ActionForm>
        ) : (
          <p className="text-meta text-muted">Everyone in the org is already in this team.</p>
        )}
      </section>
    </>
  );
}
