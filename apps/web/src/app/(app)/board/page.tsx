import type { Harness } from "@ambiently/db";
import type { Metadata } from "next";
import Link from "next/link";
import { Board, type CardTask } from "@/components/board";
import { PlanTaskButton } from "@/components/plan-task";
import { AutoSubmitSelect } from "@/components/sidebar";
import { TaskPanel } from "@/components/task-panel";
import { HARNESS_LABEL } from "@/lib/format";
import { one, withParams, type SearchParams } from "@/lib/params";
import { filterOptions, getTaskDetail, groupByStatus, listTasks, teamMembers } from "@/lib/queries";
import { canEditIn, canMove, getViewer } from "@/lib/viewer";

export const metadata: Metadata = { title: "Board" };

const select = "h-7 rounded-md border border-line bg-surface px-1.5 text-body text-ink";

export default async function BoardPage({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  const viewer = await getViewer();
  const prefix = one(params.team)?.toUpperCase();
  // Scoped to one team by default: the viewer's own team first.
  const team = viewer.teams.find((t) => t.keyPrefix === prefix) ?? viewer.teams.find((t) => t.role) ?? viewer.teams[0];
  if (!team) {
    return <p className="p-8 text-muted">You are not on a team yet. An admin can add you, or map your identity-provider group to one.</p>;
  }

  const harness = one(params.harness) as Harness | undefined;
  const [tasks, options, members, detail] = await Promise.all([
    listTasks(viewer, {
      teamId: team.id,
      scope: one(params.scope) === "mine" ? "mine" : "team",
      assignee: one(params.assignee),
      repo: one(params.repo),
      harness: harness && harness in HARNESS_LABEL ? harness : undefined,
      q: one(params.q),
      includeQuestions: one(params.questions) === "1",
    }),
    filterOptions(viewer, team.id),
    teamMembers(viewer, team.id),
    one(params.task) ? getTaskDetail(viewer, one(params.task)!) : null,
  ]);
  const cards: CardTask[] = tasks.map((t) => ({ ...t, canMove: canMove(viewer, t) }));
  const filtered = ["scope", "assignee", "repo", "harness", "q", "questions"].some((k) => one(params[k]));

  return (
    <>
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2 px-5 py-3">
        <nav aria-label="Team" className="flex items-center gap-1">
          {viewer.teams.map((t) => (
            <Link
              key={t.id}
              href={`/board?team=${t.keyPrefix}`}
              aria-current={t.id === team.id ? "page" : undefined}
              className={`rounded-md px-2 py-1 text-title ${t.id === team.id ? "font-semibold text-ink" : "text-faint hover:text-ink"}`}
            >
              {t.name}
            </Link>
          ))}
        </nav>

        <form method="get" action="/board" className="flex flex-wrap items-center gap-2">
          <input type="hidden" name="team" value={team.keyPrefix} />
          <AutoSubmitSelect name="scope" aria-label="Scope" defaultValue={one(params.scope) ?? ""} className={select}>
            <option value="">Whole team</option>
            <option value="mine">Mine</option>
          </AutoSubmitSelect>
          <AutoSubmitSelect name="assignee" aria-label="Assignee" defaultValue={one(params.assignee) ?? ""} className={select}>
            <option value="">Any assignee</option>
            {options.assignees.map((a) => (
              <option key={a.id} value={a.id}>{a.name}</option>
            ))}
          </AutoSubmitSelect>
          <AutoSubmitSelect name="repo" aria-label="Repository" defaultValue={one(params.repo) ?? ""} className={select}>
            <option value="">Any repository</option>
            {options.repos.map((r) => (
              <option key={r}>{r}</option>
            ))}
          </AutoSubmitSelect>
          <AutoSubmitSelect name="harness" aria-label="Harness" defaultValue={harness ?? ""} className={select}>
            <option value="">Any harness</option>
            {Object.entries(HARNESS_LABEL).map(([id, label]) => (
              <option key={id} value={id}>{label}</option>
            ))}
          </AutoSubmitSelect>
          <AutoSubmitSelect name="questions" aria-label="Questions" defaultValue={one(params.questions) ?? ""} className={select}>
            <option value="">Hide questions</option>
            <option value="1">Show questions</option>
          </AutoSubmitSelect>
          <input name="q" type="search" placeholder="Search" defaultValue={one(params.q) ?? ""} aria-label="Search tasks" className={`${select} w-36`} />
          {filtered && (
            <Link href={`/board?team=${team.keyPrefix}`} className="text-body text-accent hover:underline">Clear</Link>
          )}
        </form>

        {canEditIn(viewer, team.id) && (
          <div className="ml-auto">
            <PlanTaskButton teamId={team.id} teamName={team.name} members={members} repos={options.repos} returnTo={`/board?team=${team.keyPrefix}`} />
          </div>
        )}
      </header>

      {!tasks.length && !filtered ? (
        <div className="mx-5 rounded-xl border border-dashed border-line p-10 text-center">
          <p className="text-title font-medium">No tasks yet</p>
          <p className="mx-auto mt-1 max-w-md text-muted">
            Point Claude Code or Codex at the router and start a session. The first card appears here within about a minute of the first prompt.
          </p>
        </div>
      ) : (
        <Board columns={groupByStatus(cards) as Record<CardTask["status"], CardTask[]>} />
      )}

      {detail && (
        <TaskPanel
          task={detail}
          closeHref={`/board${withParams(params, { task: undefined })}`}
          canEdit={canEditIn(viewer, detail.teamId)}
          canMove={canMove(viewer, detail)}
        />
      )}
    </>
  );
}
