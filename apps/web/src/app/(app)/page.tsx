import type { Metadata } from "next";
import Link from "next/link";
import { Chip, HarnessBadge, StatusDot } from "@/components/bits";
import { TaskPanel } from "@/components/task-panel";
import { ago, daysAgo, money, STATUS_LABEL } from "@/lib/format";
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
        <span className="num w-14 text-right text-meta text-muted">{task.tokens ? money(task.cost) : ""}</span>
        <time dateTime={task.lastActivityAt} className="num w-8 text-right text-meta text-faint">{ago(task.lastActivityAt)}</time>
      </Link>
    </li>
  );
}

function Group({ title, tasks, empty, params }: { title: string; tasks: BoardTask[]; empty: string; params: Awaited<SearchParams> }) {
  return (
    <section>
      <h2 className="mb-1 px-3 text-meta font-medium uppercase tracking-wide text-faint">{title}</h2>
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
