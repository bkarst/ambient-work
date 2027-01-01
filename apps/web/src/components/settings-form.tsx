"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useActionState, useState } from "react";

/** What a settings action reports back: shown beside the form it came from. */
export interface FormState {
  ok: boolean;
  message: string;
  /** Something to show once and never again, such as a new key. */
  secret?: string;
}

const START: FormState = { ok: true, message: "" };

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

/**
 * A form whose result is reported next to its button. The page has one accented control at most,
 * so only a form that is the point of its section passes `primary`.
 */
export function ActionForm({
  action,
  children,
  submit = "Save",
  pendingLabel = "Saving…",
  primary = false,
  className = "flex flex-col gap-3",
}: {
  action: Action;
  children?: React.ReactNode;
  submit?: string;
  pendingLabel?: string;
  primary?: boolean;
  className?: string;
}) {
  const [state, formAction, pending] = useActionState(action, START);
  const button = primary
    ? "h-8 rounded-md bg-accent px-3 text-body font-medium text-accent-fg disabled:opacity-60"
    : "h-8 rounded-md border border-line bg-surface px-3 text-body text-ink hover:bg-raised disabled:opacity-60";
  return (
    <form action={formAction} className={className}>
      {children}
      <div className="flex items-center gap-3">
        <button type="submit" disabled={pending} className={button}>
          {pending ? pendingLabel : submit}
        </button>
        <p aria-live="polite" className={`text-meta ${state.ok ? "text-muted" : "text-attn"}`}>
          {state.message}
        </p>
      </div>
    </form>
  );
}

/** A form whose result is a secret shown once, with a button to copy it: a new router key and the line that installs it. */
export function SecretForm({
  action, children, submit, pendingLabel = "Creating…", copyLabel = "Copy command",
}: {
  action: Action; children?: React.ReactNode; submit: string; pendingLabel?: string; copyLabel?: string;
}) {
  const [state, formAction, pending] = useActionState(action, START);
  const [copied, setCopied] = useState(false);
  return (
    <form action={formAction} className="flex flex-col gap-3">
      {children}
      <div className="flex items-center gap-3">
        <button type="submit" disabled={pending} className="h-8 rounded-md border border-line bg-surface px-3 text-body text-ink hover:bg-raised disabled:opacity-60">
          {pending ? pendingLabel : submit}
        </button>
        <p aria-live="polite" className={`text-meta ${state.ok ? "text-muted" : "text-attn"}`}>
          {state.message}
        </p>
      </div>
      {state.secret && (
        <div className="flex flex-col gap-2">
          <pre className="overflow-x-auto rounded-md border border-line bg-raised px-3 py-2 font-mono text-meta text-ink">{state.secret}</pre>
          <button
            type="button"
            onClick={() => void navigator.clipboard.writeText(state.secret!).then(() => setCopied(true))}
            className="h-8 w-fit rounded-md border border-line bg-surface px-3 text-body text-ink hover:bg-raised"
          >
            {copied ? "Copied" : copyLabel}
          </button>
        </div>
      )}
    </form>
  );
}

/** A one-button action inside a row, such as removing a member. */
export function RowAction({ action, children }: { action: (prev: FormState) => Promise<FormState>; children: React.ReactNode }) {
  const [state, formAction, pending] = useActionState(action, START);
  return (
    <form action={formAction} className="flex items-center gap-2">
      {!state.ok && <span aria-live="polite" className="text-meta text-attn">{state.message}</span>}
      <button type="submit" disabled={pending} className="rounded-md px-2 py-1 text-meta text-muted hover:bg-raised hover:text-ink disabled:opacity-60">
        {children}
      </button>
    </form>
  );
}

const SECTIONS = [
  { href: "/settings/teams", label: "Teams", orgOnly: false },
  { href: "/settings/people", label: "People", orgOnly: true },
  { href: "/settings/integrations", label: "Integrations", orgOnly: true },
  { href: "/settings/unattributed", label: "Unattributed", orgOnly: false },
  { href: "/settings/audit", label: "Audit log", orgOnly: true },
];

export function SettingsNav({ orgAdmin }: { orgAdmin: boolean }) {
  const pathname = usePathname();
  return (
    <nav aria-label="Settings" className="flex gap-1 border-b border-line px-6">
      {SECTIONS.filter((s) => orgAdmin || !s.orgOnly).map((s) => {
        const current = pathname.startsWith(s.href);
        return (
          <Link
            key={s.href}
            href={s.href}
            aria-current={current ? "page" : undefined}
            className={`-mb-px border-b-2 px-2 py-2.5 text-body ${current ? "border-accent font-medium text-ink" : "border-transparent text-muted hover:text-ink"}`}
          >
            {s.label}
          </Link>
        );
      })}
    </nav>
  );
}
