"use client";

import { TASK_STATUSES, type TaskStatus } from "@ambiently/db/constants";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { editTaskAction, moveTaskAction, resolveSuggestionAction, resumeAutoAction, setCriterionAction } from "@/app/actions";
import { STATUS_LABEL } from "@/lib/format";

/** Closes the panel on Escape, wherever focus is. */
export function CloseOnEscape({ href }: { href: string }) {
  const router = useRouter();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || document.querySelector("dialog[open]")) return;
      if (document.activeElement instanceof HTMLElement && document.activeElement.isContentEditable) return;
      router.push(href, { scroll: false });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [href, router]);
  return null;
}

/** The keyboard equivalent of dragging a card: pick a status. */
export function StatusSelect({ taskKey, status, disabled }: { taskKey: string; status: TaskStatus; disabled: boolean }) {
  const [pending, start] = useTransition();
  return (
    <select
      aria-label="Status"
      value={status}
      disabled={disabled || pending}
      onChange={(e) => start(() => moveTaskAction(taskKey, e.target.value as TaskStatus))}
      className="h-7 rounded-md border border-line bg-surface px-2 text-body text-ink disabled:opacity-60"
    >
      {TASK_STATUSES.map((s) => (
        <option key={s} value={s}>
          {STATUS_LABEL[s]}
        </option>
      ))}
    </select>
  );
}

export function ResumeAutoButton({ taskKey }: { taskKey: string }) {
  const [pending, start] = useTransition();
  return (
    <button
      type="button"
      disabled={pending}
      onClick={() => start(() => resumeAutoAction(taskKey))}
      className="h-7 rounded-md border border-line px-2 text-body text-accent hover:bg-accent-soft disabled:opacity-60"
    >
      Resume auto
    </button>
  );
}

/** Text that edits in place. Saving locks the field against later automatic summaries. */
export function EditableText({
  taskKey, field, value, canEdit, multiline, placeholder, className,
}: {
  taskKey: string; field: "title" | "description"; value: string; canEdit: boolean; multiline?: boolean; placeholder?: string; className?: string;
}) {
  const [editing, setEditing] = useState(false);
  const [pending, start] = useTransition();
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (editing) ref.current?.select();
  }, [editing]);

  if (!editing) {
    return (
      <div className={`group flex items-start gap-2 ${className ?? ""}`}>
        <span className={`min-w-0 flex-1 whitespace-pre-wrap ${value ? "" : "text-faint"}`}>{value || placeholder}</span>
        {canEdit && (
          <button type="button" onClick={() => setEditing(true)} className="shrink-0 text-meta font-normal text-accent opacity-0 focus:opacity-100 group-hover:opacity-100">
            Edit
          </button>
        )}
      </div>
    );
  }
  return (
    <form
      action={(formData) =>
        start(async () => {
          await editTaskAction(taskKey, formData);
          setEditing(false);
        })
      }
      className="flex flex-col gap-1.5"
    >
      <textarea
        ref={ref}
        name={field}
        defaultValue={value}
        rows={multiline ? 4 : 2}
        required={field === "title"}
        aria-label={field}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            setEditing(false);
          }
          if (e.key === "Enter" && (!multiline || e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            e.currentTarget.form?.requestSubmit();
          }
        }}
        className={`w-full resize-y rounded-md border border-line bg-surface p-2 text-ink ${className ?? ""}`}
      />
      <div className="flex gap-2 text-body font-normal">
        <button type="submit" disabled={pending} className="h-7 rounded-md bg-accent px-2.5 text-accent-fg disabled:opacity-60">
          Save
        </button>
        <button type="button" onClick={() => setEditing(false)} className="h-7 rounded-md px-2 text-muted hover:bg-raised">
          Cancel
        </button>
      </div>
    </form>
  );
}

export function CriterionBox({ taskKey, index, text, done, canEdit }: { taskKey: string; index: number; text: string; done: boolean; canEdit: boolean }) {
  const [pending, start] = useTransition();
  return (
    <label className="flex items-start gap-2 py-0.5">
      <input
        type="checkbox"
        checked={done}
        disabled={!canEdit || pending}
        onChange={(e) => start(() => setCriterionAction(taskKey, index, e.target.checked))}
        className="mt-0.5 size-3.5 accent-(--accent)"
      />
      <span className={done ? "text-muted line-through" : ""}>{text}</span>
    </label>
  );
}

export function SuggestionButtons({ taskKey }: { taskKey: string }) {
  const [pending, start] = useTransition();
  return (
    <div className="mt-2 flex gap-2">
      <button type="button" disabled={pending} onClick={() => start(() => resolveSuggestionAction(taskKey, true))} className="h-7 rounded-md bg-accent px-2.5 text-accent-fg disabled:opacity-60">
        Accept
      </button>
      <button type="button" disabled={pending} onClick={() => start(() => resolveSuggestionAction(taskKey, false))} className="h-7 rounded-md px-2 text-muted hover:bg-surface disabled:opacity-60">
        Dismiss
      </button>
    </div>
  );
}

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        await navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
      className="h-7 rounded-md border border-line px-2 text-body text-ink hover:bg-raised"
    >
      {copied ? "Copied" : label}
    </button>
  );
}
