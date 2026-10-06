"use client";

import { useRef } from "react";
import { useFormStatus } from "react-dom";
import { planTaskAction } from "@/app/actions";

const field = "w-full rounded-md border border-line bg-surface px-2 py-1.5 text-body text-ink";

function Submit() {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending} className="h-8 rounded-md bg-accent px-3 text-body font-medium text-accent-fg disabled:opacity-60">
      {pending ? "Planning…" : "Plan task"}
    </button>
  );
}

export interface PlanTaskProps {
  teamId: string;
  teamName: string;
  members: { id: string; name: string }[];
  repos: string[];
  returnTo: string;
}

export function PlanTaskForm({ teamId, members, repos, returnTo, onCancel }: PlanTaskProps & { onCancel?: () => void }) {
  return (
    <form action={planTaskAction} className="flex flex-col gap-3">
      <input type="hidden" name="teamId" value={teamId} />
      <input type="hidden" name="returnTo" value={returnTo} />
      <label className="flex flex-col gap-1 text-meta text-muted">
        Title
        <input name="title" required maxLength={200} autoFocus placeholder="Add rate limiting to upload API" className={field} />
      </label>
      <label className="flex flex-col gap-1 text-meta text-muted">
        Description
        <textarea name="description" rows={3} className={field} />
      </label>
      <label className="flex flex-col gap-1 text-meta text-muted">
        Acceptance criteria, one per line
        <textarea name="criteria" rows={3} className={field} />
      </label>
      <div className="grid grid-cols-2 gap-3">
        <label className="flex flex-col gap-1 text-meta text-muted">
          Assignee
          <select name="ownerId" className={field} defaultValue="">
            <option value="">Unassigned</option>
            {members.map((m) => (
              <option key={m.id} value={m.id}>{m.name}</option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-meta text-muted">
          Priority
          <select name="priority" className={field} defaultValue="">
            <option value="">None</option>
            {["P0", "P1", "P2", "P3"].map((p) => (
              <option key={p}>{p}</option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-meta text-muted">
          Repository
          <input name="repo" list="plan-repos" placeholder="owner/name" className={field} />
          <datalist id="plan-repos">
            {repos.map((r) => (
              <option key={r} value={r} />
            ))}
          </datalist>
        </label>
        <label className="flex flex-col gap-1 text-meta text-muted">
          Due date
          <input type="date" name="dueDate" className={field} />
        </label>
      </div>
      <div className="flex justify-end gap-2 pt-1">
        {onCancel && (
          <button type="button" onClick={onCancel} className="h-8 rounded-md px-3 text-body text-muted hover:bg-raised">
            Cancel
          </button>
        )}
        <Submit />
      </div>
    </form>
  );
}

/** The board's one accented control: opens the planning form in a dialog. */
export function PlanTaskButton(props: PlanTaskProps) {
  const ref = useRef<HTMLDialogElement>(null);
  return (
    <>
      <button type="button" onClick={() => ref.current?.showModal()} className="h-8 rounded-md bg-accent px-3 text-body font-medium text-accent-fg">
        Plan task
      </button>
      <dialog ref={ref} aria-label="Plan a task" className="m-auto w-full max-w-lg rounded-xl border border-line bg-surface p-5 text-ink shadow-2xl">
        <h2 className="mb-3 text-title font-semibold">Plan a task in {props.teamName}</h2>
        <PlanTaskForm {...props} onCancel={() => ref.current?.close()} />
      </dialog>
    </>
  );
}
