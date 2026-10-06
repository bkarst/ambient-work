import type { Metadata } from "next";
import type { ReactNode } from "react";
import Link from "next/link";
import { Chip, HarnessBadge, StatusDot } from "@/components/bits";
import { TaskPanel } from "@/components/task-panel";
import { ago, daysAgo, money, STATUS_LABEL, tokens } from "@/lib/format";
import { one, withParams, type SearchParams } from "@/lib/params";
import { getTaskDetail, listTasks, type BoardTask } from "@/lib/queries";
import { canEditIn, canMove, getViewer } from "@/lib/viewer";

export const metadata: Metadata = { title: "Home" };

function Row({ task, href }: { task: BoardTask; href: string }) {
  return (
    <li>
      <Link href={href} scroll={false} className="flex items-center gap-3 rounded-lg px-3 py-2 hover:bg-raised">
        <StatusDot status={task.status} />
        <span className="w-16 shrink-0 font-mono text-meta text-faint">{task.key}</span>
        <span className="min-w-0 flex-1 truncate text-ink">{task.title}</span>
        {task.hasSuggestion && <Chip tone="attn">Suggested update</Chip>}
        {task.chip && <Chip>{task.chip}</Chip>}
        {task.harnesses.map((h) => (
          <HarnessBadge key={h} harness={h} />
        ))}
        {COLUMNS.map((c) => (
          <span key={c.label} className={`num ${c.width} text-right text-meta ${c.label === "when" ? "text-faint" : "text-muted"}`}>
            {c.cell(task)}
          </span>
        ))}
      </Link>
    </li>
  );
}

/** The numbers each row shows, in order; a count is blank rather than 0 while the task has no traffic. */
const COLUMNS: { label: string; width: string; cell: (t: BoardTask) => ReactNode }[] = [
  { label: "prompts", width: "w-12", cell: (t) => t.prompts || "" },
  { label: "tools", width: "w-12", cell: (t) => t.toolCalls || "" },
  { label: "in", width: "w-12", cell: (t) => (t.inputTokens ? tokens(t.inputTokens) : "") },
  { label: "out", width: "w-12", cell: (t) => (t.outputTokens ? tokens(t.outputTokens) : "") },
  { label: "cost", width: "w-14", cell: (t) => (t.tokens ? money(t.cost) : "") },
  { label: "when", width: "w-8", cell: (t) => <time dateTime={t.lastActivityAt}>{ago(t.lastActivityAt)}</time> },
];

/** The group's title with the column labels lined up over the rows. */
function Heading({ title }: { title: string }) {
  return (
    <div className="mb-1 flex items-baseline gap-3 px-3 text-meta font-medium uppercase tracking-wide text-faint">
      <h2 className="min-w-0 flex-1">{title}</h2>
      {COLUMNS.map((c) => (
        <span key={c.label} className={`${c.width} text-right`}>
          {c.label}
        </span>
      ))}
    </div>
  );
}

function Group({ title, tasks, empty, params }: { title: string; tasks: BoardTask[]; empty: string; params: Awaited<SearchParams> }) {
  return (
    <section>
      <Heading title={title} />
      {tasks.length ? (
        <ul className="rounded-xl border border-line bg-surface p-1">
          {tasks.map((t) => (
            <Row key={t.key} task={t} href={`/${withParams(params, { task: t.key })}`} />
          ))}
        </ul>
      ) : (
        <p className="rounded-xl border border-dashed border-line px-3 py-4 text-muted">{empty}</p>
      )}
    </section>
  );
}

export default async function HomePage({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  const viewer = await getViewer();
  const [mine, detail] = await Promise.all([
    listTasks(viewer, { scope: "mine" }),
    one(params.task) ? getTaskDetail(viewer, one(params.task)!) : null,
  ]);
  const week = daysAgo(7);
  const needsYou = mine.filter((t) => t.hasSuggestion);
  const inFlight = mine.filter((t) => t.status === "in_progress" || t.status === "tested");
  const shipped = mine.filter((t) => (t.status === "completed" || t.status === "deployed") && new Date(t.lastActivityAt).getTime() >= week);
  const upNext = mine.filter((t) => t.status === "planned");
  const weekCost = mine.filter((t) => new Date(t.lastActivityAt).getTime() >= week).reduce((sum, t) => sum + t.cost, 0);

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 overflow-y-auto px-6 py-6">
      <header className="flex items-baseline justify-between">
        <h1 className="text-title font-semibold">{viewer.name.split(" ")[0]}&rsquo;s work</h1>
        <p className="num text-meta text-muted">{money(weekCost)} estimated on tasks active this week</p>
      </header>
      {needsYou.length > 0 && <Group title="Needs you" tasks={needsYou} empty="" params={params} />}
      <Group title="In flight" tasks={inFlight} params={params} empty="Nothing in flight. Your next task appears here once an agent session starts." />
      <Group title="Recently shipped" tasks={shipped} params={params} empty="Nothing completed or deployed in the last 7 days." />
      <Group title="Up next" tasks={upNext} params={params} empty="No planned tasks are assigned to you." />
      <p className="px-3 text-meta text-faint">
        {mine.length} tasks across {viewer.teams.map((t) => t.name).join(", ")} · statuses: {Object.values(STATUS_LABEL).join(" → ")}
      </p>
      {detail && (
        <TaskPanel task={detail} closeHref={`/${withParams(params, { task: undefined })}`} canEdit={canEditIn(viewer, detail.teamId)} canMove={canMove(viewer, detail)} />
      )}
    </div>
  );
}
