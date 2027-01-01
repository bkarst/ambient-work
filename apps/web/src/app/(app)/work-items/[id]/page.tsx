import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { clearPushLockAction } from "@/app/settings-actions";
import { Avatar, StatusDot } from "@/components/bits";
import { OutsideLink } from "@/components/outside-link";
import { RowAction } from "@/components/settings-form";
import { clock, money, STATUS_LABEL, tokens, TOOL_LABEL } from "@/lib/format";
import { getWorkItem } from "@/lib/work-item-queries";
import { getViewer } from "@/lib/viewer";

export const metadata: Metadata = { title: "Work item" };

/**
 * The page the link in Jira, monday.com or GitHub points at (spec/pms-integration.md § Dashboard):
 * the work item, its tasks with how each was linked, and the totals.
 */
export default async function WorkItemPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const viewer = await getViewer();
  const w = await getWorkItem(viewer, id);
  if (!w) notFound();

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 px-6 py-6">
      <header>
        <p className="text-meta text-faint">{TOOL_LABEL[w.tool]} · {w.connection} · {w.container}</p>
        <h1 className="mt-1 text-title font-semibold">
          <span className="font-mono text-muted">{w.reference}</span> {w.title}
        </h1>
        <p className="mt-1 text-meta text-muted">
          {w.deleted ? "Deleted in the tool" : (w.statusLabel ?? w.statusCategory)}
          {w.assignees.length ? ` · ${w.assignees.join(", ")}` : ""} · <OutsideLink href={w.url} className="text-accent hover:underline">Open in {TOOL_LABEL[w.tool]}</OutsideLink>
        </p>
      </header>

      <section aria-label="Totals" className="rounded-xl border border-line bg-surface p-4">
        <p className="num text-title font-semibold">
          {money(w.totals.cost)} <span className="text-body font-normal text-muted">· {tokens(w.totals.tokens)} tokens · {w.totals.tasks} agent {w.totals.tasks === 1 ? "task" : "tasks"}</span>
        </p>
        <p className="mt-1 text-meta text-muted">
          {w.lastWrittenAt ? `Written into ${TOOL_LABEL[w.tool]} ${clock(w.lastWrittenAt)}.` : `Not yet written into ${TOOL_LABEL[w.tool]}.`}
          {w.hidden > 0 && ` ${w.hidden} private ${w.hidden === 1 ? "task counts" : "tasks count"} toward the totals and ${w.hidden === 1 ? "is" : "are"} not listed here.`}
        </p>
        {w.createdForTaskId && (
          <div className="mt-1 text-meta text-muted">
            <p>Created by Ambiently in push mode. It keeps the title, description and status current, except for fields a person changes in the tool.</p>
            {w.lockedFields.length > 0 && (
              <ul className="mt-1 flex flex-wrap items-center gap-3">
                {w.lockedFields.map((f) => (
                  <li key={f} className="flex items-center gap-2">
                    <span>A person took over its {f}.</span>
                    {w.canUnlock && <RowAction action={clearPushLockAction.bind(null, w.id, f)}>Give it back to Ambiently</RowAction>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>

      <section aria-label="Tasks" className="rounded-xl border border-line bg-surface p-4">
        <h2 className="text-title font-semibold">Agent tasks</h2>
        {w.tasks.length ? (
          <ul className="mt-2 divide-y divide-line">
            {w.tasks.map((t) => (
              <li key={t.key} className="flex flex-wrap items-center gap-3 py-2">
                <StatusDot status={t.status} />
                <Link href={`/board?task=${t.key}`} className="font-mono text-meta text-muted hover:text-ink">{t.key}</Link>
                <span className="min-w-0 flex-1 truncate text-body text-ink">{t.title}</span>
                <span className="flex items-center gap-1 text-meta text-muted"><Avatar name={t.ownerName} /> {t.ownerName ?? "CI"}</span>
                <span className="num text-meta text-muted">{STATUS_LABEL[t.status]} · {money(t.cost)}</span>
                <span className="w-full text-meta text-faint sm:w-auto">{t.how}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-2 text-muted">No task you can see is linked to it.</p>
        )}
      </section>

      {w.history.length > 0 && (
        <section aria-label="History" className="rounded-xl border border-line bg-surface p-4">
          <h2 className="text-title font-semibold">History</h2>
          <ol className="mt-2 space-y-1 text-body">
            {w.history.map((h) => (
              <li key={h.id} className="grid grid-cols-[5.5rem_1fr] gap-2">
                <time dateTime={h.at} className="num text-meta text-faint">{clock(h.at)}</time>
                <span className="text-muted">
                  <span className="font-mono">{h.taskKey}</span> {h.kind === "link" ? "linked" : "unlinked"} {h.source === "user" ? `by ${h.actorName ?? "someone"}` : "automatically"}
                </span>
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}
