"use client";

import { TASK_STATUSES, type TaskStatus } from "@ambiently/db/constants";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { startTransition, useOptimistic, useState } from "react";
import { moveTaskAction } from "@/app/actions";
import { ago, COST_STATE_LABEL, money, STATUS_LABEL, tokens } from "@/lib/format";
import type { BoardTask } from "@/lib/queries";
import { Avatar, Chip, HarnessBadge, SourceMark, StatusDot } from "./bits";

export type CardTask = BoardTask & { canMove: boolean };

function Card({ task, href, onDragStart, onDragEnd }: { task: CardTask; href: string; onDragStart: () => void; onDragEnd: () => void }) {
  const place = [task.repo?.split("/").pop(), task.branch].filter(Boolean).join(" · ");
  return (
    <li
      draggable={task.canMove}
      onDragStart={(e) => {
        e.dataTransfer.setData("text/plain", task.key);
        e.dataTransfer.effectAllowed = "move";
        onDragStart();
      }}
      onDragEnd={onDragEnd}
      className={`card-in rounded-lg border border-line bg-surface shadow-[0_1px_0_rgb(0_0_0/0.03)] ${task.canMove ? "cursor-grab active:cursor-grabbing" : ""}`}
    >
      <Link href={href} scroll={false} className="block rounded-lg p-3 hover:bg-raised" draggable={false}>
        <div className="flex items-center justify-between gap-2">
          <span className="font-mono text-meta text-faint">{task.key}</span>
          <SourceMark locked={task.locked} />
        </div>
        <p className="mt-1 line-clamp-2 text-body font-medium text-ink">{task.title}</p>
        {task.description && <p className="mt-0.5 line-clamp-2 text-meta text-muted">{task.description}</p>}

        {(task.chip || task.workItem || task.flags.untested || task.flags.partialTests || task.hasSuggestion || task.priority || task.type === "question") && (
          <div className="mt-2 flex flex-wrap gap-1">
            {task.priority && <Chip>{task.priority}</Chip>}
            {task.workItem && <Chip>{task.workItem}</Chip>}
            {task.chip && <Chip>{task.chip}</Chip>}
            {task.flags.untested && <Chip>Untested</Chip>}
            {task.flags.partialTests && <Chip>Partial tests</Chip>}
            {task.type === "question" && <Chip>Question</Chip>}
            {task.hasSuggestion && <Chip tone="attn">Suggested update</Chip>}
          </div>
        )}

        <div className="mt-2.5 flex items-center gap-1.5 text-meta text-muted">
          <Avatar name={task.ownerName} />
          {task.harnesses.map((h) => (
            <HarnessBadge key={h} harness={h} />
          ))}
          {task.viaHooks && (
            <span title="Captured through the agent's hooks, not the router" className="font-mono text-[0.625rem] text-faint">
              hooks
            </span>
          )}
          <span className="min-w-0 flex-1 truncate">{place}</span>
        </div>
        <div className="num mt-1.5 flex items-center justify-between text-meta text-faint">
          <span title={`${COST_STATE_LABEL[task.costState]} cost`}>
            {task.tokens > 0 ? (
              <>
                <span className="text-muted">{money(task.cost)}</span> {COST_STATE_LABEL[task.costState].toLowerCase()} · {tokens(task.tokens)} tokens
              </>
            ) : (
              "No agent work yet"
            )}
          </span>
          <time dateTime={task.lastActivityAt} title="Last activity" suppressHydrationWarning>{ago(task.lastActivityAt)}</time>
        </div>
      </Link>
    </li>
  );
}

export function Board({ columns }: { columns: Record<TaskStatus, CardTask[]> }) {
  const params = useSearchParams();
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<TaskStatus | null>(null);
  const [optimistic, move] = useOptimistic(columns, (state, m: { key: string; status: TaskStatus }) => {
    const next = Object.fromEntries(TASK_STATUSES.map((s) => [s, state[s].filter((t) => t.key !== m.key)])) as typeof state;
    const task = TASK_STATUSES.flatMap((s) => state[s]).find((t) => t.key === m.key);
    if (task) next[m.status] = [{ ...task, status: m.status, locked: true, statusSource: "manual", chip: null }, ...next[m.status]];
    return next;
  });

  const hrefFor = (key: string) => {
    const q = new URLSearchParams(params);
    q.set("task", key);
    return `?${q}`;
  };

  const drop = (status: TaskStatus, key: string) => {
    setOver(null);
    setDragging(null);
    const task = TASK_STATUSES.flatMap((s) => optimistic[s]).find((t) => t.key === key);
    if (!task || task.status === status || !task.canMove) return;
    startTransition(async () => {
      move({ key, status });
      await moveTaskAction(key, status);
    });
  };

  return (
    <div className="grid min-h-0 flex-1 auto-cols-[minmax(13.5rem,1fr)] grid-flow-col gap-3 overflow-x-auto px-5 pb-5">
      {TASK_STATUSES.map((status) => {
        const tasks = optimistic[status];
        const cost = tasks.reduce((sum, t) => sum + t.cost, 0);
        return (
          <section
            key={status}
            aria-label={STATUS_LABEL[status]}
            onDragOver={(e) => {
              if (!dragging) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              setOver(status);
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(null);
            }}
            onDrop={(e) => {
              e.preventDefault();
              drop(status, e.dataTransfer.getData("text/plain"));
            }}
            className={`flex min-h-0 flex-col rounded-xl border transition-colors duration-200 ${over === status ? "border-accent bg-accent-soft" : "border-transparent bg-raised"}`}
          >
            <header className="flex items-center gap-2 px-3 pb-2 pt-3">
              <StatusDot status={status} />
              <h2 className="text-body font-medium text-ink">{STATUS_LABEL[status]}</h2>
              <span className="num text-meta text-faint">{tasks.length}</span>
              {cost > 0 && <span className="num ml-auto text-meta text-faint">{money(cost)}</span>}
            </header>
            <ul className="flex min-h-24 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2">
              {tasks.map((t) => (
                <Card key={t.key} task={t} href={hrefFor(t.key)} onDragStart={() => setDragging(t.key)} onDragEnd={() => { setDragging(null); setOver(null); }} />
              ))}
              {!tasks.length && <li className="px-1 py-6 text-center text-meta text-faint">Nothing here</li>}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
