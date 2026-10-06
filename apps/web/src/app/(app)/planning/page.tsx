import type { Metadata } from "next";
import Link from "next/link";
import { Avatar, Chip } from "@/components/bits";
import { PlanTaskForm } from "@/components/plan-task";
import { TaskPanel } from "@/components/task-panel";
import { one, withParams, type SearchParams } from "@/lib/params";
import { filterOptions, getTaskDetail, listTasks, teamMembers } from "@/lib/queries";
import { canEditIn, canMove, getViewer } from "@/lib/viewer";

export const metadata: Metadata = { title: "Planning" };

const PRIORITY_ORDER = ["P0", "P1", "P2", "P3", null];

export default async function PlanningPage({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  const viewer = await getViewer();
  const prefix = one(params.team)?.toUpperCase();
  const team = viewer.teams.find((t) => t.keyPrefix === prefix) ?? viewer.teams.find((t) => t.role) ?? viewer.teams[0];
  if (!team) return <p className="p-8 text-muted">You are not on a team yet.</p>;

  const [planned, options, members, detail] = await Promise.all([
    listTasks(viewer, { teamId: team.id, status: "planned" }),
    filterOptions(viewer, team.id),
    teamMembers(viewer, team.id),
    one(params.task) ? getTaskDetail(viewer, one(params.task)!) : null,
  ]);
  const backlog = [...planned].sort((a, b) => PRIORITY_ORDER.indexOf(a.priority) - PRIORITY_ORDER.indexOf(b.priority));
  const base = `/planning?team=${team.keyPrefix}`;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-6 py-5">
      <header className="mb-4 flex items-center gap-1">
        {viewer.teams.map((t) => (
          <Link
            key={t.id}
            href={`/planning?team=${t.keyPrefix}`}
            aria-current={t.id === team.id ? "page" : undefined}
            className={`rounded-md px-2 py-1 text-title ${t.id === team.id ? "font-semibold text-ink" : "text-faint hover:text-ink"}`}
          >
            {t.name}
          </Link>
        ))}
      </header>
      <div className="grid gap-6 lg:grid-cols-[1fr_22rem]">
        <section aria-label="Backlog">
          <h2 className="mb-1 px-1 text-meta font-medium uppercase tracking-wide text-faint">Backlog · {backlog.length}</h2>
          {backlog.length ? (
            <ul className="rounded-xl border border-line bg-surface p-1">
              {backlog.map((t) => {
                // Ready check: work should only start once the card says where, who and what done means.
                const missing = [!t.repo && "repository", !t.ownerId && "assignee", !t.criteria.total && "acceptance criteria"].filter(Boolean);
                return (
                  <li key={t.key}>
                    <Link href={`/planning${withParams(params, { task: t.key })}`} scroll={false} className="flex items-center gap-3 rounded-lg px-3 py-2 hover:bg-raised">
                      <span className="w-8 shrink-0">{t.priority && <Chip>{t.priority}</Chip>}</span>
                      <span className="w-16 shrink-0 font-mono text-meta text-faint">{t.key}</span>
                      <span className="min-w-0 flex-1 truncate text-ink">{t.title}</span>
                      {missing.length ? <span className="text-meta text-muted">Needs {missing.join(", ")}</span> : <Chip>Ready</Chip>}
                      {t.ownerId && <Avatar name={t.ownerName} />}
                    </Link>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="rounded-xl border border-dashed border-line px-3 py-6 text-muted">Plan a task and it appears here, ready for an agent to pick up.</p>
          )}
        </section>
        {canEditIn(viewer, team.id) && (
          <section aria-label="New task" className="rounded-xl border border-line bg-surface p-4">
            <h2 className="mb-3 text-title font-semibold">Plan a task</h2>
            <PlanTaskForm teamId={team.id} teamName={team.name} members={members} repos={options.repos} returnTo={base} />
          </section>
        )}
      </div>
      {detail && (
        <TaskPanel task={detail} closeHref={`/planning${withParams(params, { task: undefined })}`} canEdit={canEditIn(viewer, detail.teamId)} canMove={canMove(viewer, detail)} />
      )}
    </div>
  );
}
