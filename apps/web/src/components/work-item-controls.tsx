"use client";

import { useActionState, useState, useTransition } from "react";
import { acceptWorkItemAction, dismissWorkItemAction, linkWorkItemAction, unlinkWorkItemAction } from "@/app/actions";
import type { FormState } from "@/components/settings-form";
import type { TaskWorkItem } from "@/lib/queries";

const START: FormState = { ok: true, message: "" };
const small = "h-7 rounded-md border border-line bg-surface px-2 text-meta text-ink hover:bg-raised disabled:opacity-60";

/** Accept or dismiss a suggestion. */
export function SuggestionControls({ taskKey, workItemId }: { taskKey: string; workItemId: string }) {
  const [pending, start] = useTransition();
  return (
    <span className="flex gap-1.5">
      <button type="button" disabled={pending} onClick={() => start(() => acceptWorkItemAction(taskKey, workItemId))} className="h-7 rounded-md border border-line px-2 text-meta text-accent hover:bg-accent-soft disabled:opacity-60">
        Link it
      </button>
      <button type="button" disabled={pending} onClick={() => start(() => dismissWorkItemAction(taskKey, workItemId))} className={small}>
        Dismiss
      </button>
    </span>
  );
}

/** "Not this work item", with a reason and, for a link made from a branch, the choice to block that branch. */
export function UnlinkControls({ taskKey, item }: { taskKey: string; item: TaskWorkItem }) {
  const [open, setOpen] = useState(false);
  const [state, formAction, pending] = useActionState(async (_prev: FormState, form: FormData) => unlinkWorkItemAction(taskKey, form), START);
  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} className={small}>
        Not this work item
      </button>
    );
  }
  return (
    <form action={formAction} className="flex flex-wrap items-center gap-2">
      <input type="hidden" name="workItemId" value={item.workItemId} />
      <select name="reason" aria-label="Reason" defaultValue="wrong_item" className="h-7 rounded-md border border-line bg-surface px-1.5 text-meta text-ink">
        <option value="wrong_item">Wrong item</option>
        <option value="not_tracked">Not tracked work</option>
        <option value="other">Other</option>
      </select>
      {item.method === "branch" && (
        <label className="flex items-center gap-1 text-meta text-muted">
          <input type="checkbox" name="blockBranch" /> Also stop linking this branch to {item.reference}
        </label>
      )}
      <button type="submit" disabled={pending} className={small}>Remove</button>
      <button type="button" onClick={() => setOpen(false)} className="text-meta text-muted hover:text-ink">Cancel</button>
      {!state.ok && <span className="text-meta text-attn">{state.message}</span>}
    </form>
  );
}

/** Link a work item by what people write for it. */
export function LinkByReference({ taskKey }: { taskKey: string }) {
  const [state, formAction, pending] = useActionState(linkWorkItemAction.bind(null, taskKey), START);
  return (
    <form action={formAction} className="flex flex-wrap items-center gap-2">
      <input name="reference" required placeholder="PAY-142, an item id, #12" aria-label="Work item reference" className="h-7 w-48 rounded-md border border-line bg-surface px-2 font-mono text-meta text-ink" />
      <button type="submit" disabled={pending} className={small}>{pending ? "Linking…" : "Link work item"}</button>
      <span aria-live="polite" className={`text-meta ${state.ok ? "text-muted" : "text-attn"}`}>{state.message}</span>
    </form>
  );
}
