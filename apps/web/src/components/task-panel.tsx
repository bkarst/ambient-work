import Link from "next/link";
import { clock, COST_STATE_LABEL, HARNESS_LABEL, money, STATUS_LABEL, tokens, TOOL_LABEL } from "@/lib/format";
import type { TaskDetail } from "@/lib/queries";
import { Avatar, Chip, HarnessBadge, SourceMark, StatusDot } from "./bits";
import { OutsideLink } from "./outside-link";
import { CloseOnEscape, CopyButton, CriterionBox, EditableText, ResumeAutoButton, StatusSelect, SuggestionButtons } from "./panel-controls";
import { LinkByReference, SuggestionControls, UnlinkControls } from "./work-item-controls";


type Signal = TaskDetail["signals"][number];

function signalText(s: Signal): string {
  const ok = s.outcome === "success";
  switch (s.kind) {
    case "test_run":
      return `${ok ? "Tests passed" : "Tests failed"}${s.partial ? " (subset)" : ""}`;
    case "edit":
      return `Edited ${s.files.map((f) => f.split("/").pop()).join(", ") || "a file"}`;
    case "commit":
      return `Committed${s.sha ? ` ${s.sha.slice(0, 7)}` : ""}`;
    case "push":
      return "Pushed";
    case "pr_opened":
      return "Opened pull request";
    case "pr_merged":
      return "Merged pull request";
    case "deploy":
      return "Deployed";
  }
}

type Row = { at: string; id: string } & (
  | { type: "turn"; who: string | null; harness: TaskDetail["turns"][number]["harness"]; prompt: string | null }
  | { type: "signal"; text: string; detail: string | null; url: string | null; isEvidence: boolean; failed: boolean }
  | { type: "event"; text: string }
);

function timeline(t: TaskDetail): Row[] {
  const rows: Row[] = [];
  for (const x of t.turns) rows.push({ type: "turn", id: x.id, at: x.at, who: x.userName, harness: x.harness, prompt: x.prompt });
  // A run of edits reads as one line.
  let run: Signal[] = [];
  const flush = () => {
    if (!run.length) return;
    const files = [...new Set(run.flatMap((s) => s.files.map((f) => f.split("/").pop()!)))];
    rows.push({
      type: "signal", id: run[0].id, at: run[0].at, url: null, failed: false, isEvidence: run.some((s) => s.isEvidence),
      text: files.length > 3 ? `Edited ${files.length} files` : `Edited ${files.join(", ") || "a file"}`, detail: null,
    });
    run = [];
  };
  for (const s of t.signals) {
    if (s.kind === "edit") {
      run.push(s);
      continue;
    }
    flush();
    rows.push({ type: "signal", id: s.id, at: s.at, text: signalText(s), detail: s.command, url: s.url, isEvidence: s.isEvidence, failed: s.outcome === "failure" });
  }
  flush();
  for (const e of t.events) {
    if (e.kind === "status_change") {
      const by = e.source === "user" ? (e.actorName ?? "someone") : e.source === "rule" ? "automatically, from evidence" : `by the ${e.source}`;
      rows.push({ type: "event", id: e.id, at: e.at, text: `Moved to ${STATUS_LABEL[e.to as keyof typeof STATUS_LABEL] ?? e.to} ${e.source === "user" ? `by ${by}` : by}` });
    } else if (e.kind === "edit" && (e.field === "title" || e.field === "description")) {
      rows.push({ type: "event", id: e.id, at: e.at, text: `${e.source === "summarizer" ? "Summary updated the" : `${e.actorName ?? "Someone"} edited the`} ${e.field}` });
    } else if (e.kind === "created") {
      rows.push({ type: "event", id: e.id, at: e.at, text: e.source === "user" ? `Planned by ${e.actorName ?? "someone"}` : "Created from agent traffic" });
    } else if (e.field === "work_item" && (e.kind === "link" || e.kind === "unlink")) {
      const ref = e.kind === "link" ? e.to : e.from;
      rows.push({ type: "event", id: e.id, at: e.at, text: `${e.kind === "link" ? "Linked to" : "Unlinked from"} ${ref} ${e.source === "user" ? `by ${e.actorName ?? "someone"}` : "automatically"}` });
    }
  }
  return rows.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

function Section({ title, children, aside }: { title: string; children: React.ReactNode; aside?: React.ReactNode }) {
  return (
    <section className="border-t border-line px-5 py-4">
      <div className="mb-2 flex items-baseline justify-between">
        <h3 className="text-meta font-medium uppercase tracking-wide text-faint">{title}</h3>
        {aside}
      </div>
      {children}
    </section>
  );
}

export function TaskPanel({ task: t, closeHref, canEdit, canMove }: { task: TaskDetail; closeHref: string; canEdit: boolean; canMove: boolean }) {
  const locked = t.locks.status === true;
  const evidence = t.signals.filter((s) => s.isEvidence);
  const prs = [...new Set(t.signals.map((s) => s.url).filter((u): u is string => !!u))];
  const startPrompt = `${t.key}: ${t.title}${t.acceptanceCriteria.length ? `\n\nAcceptance criteria:\n${t.acceptanceCriteria.map((c) => `- ${c.text}`).join("\n")}` : ""}`;
  const quoted = `'${startPrompt.replaceAll("'", `'\\''`)}'`;

  return (
    <aside
      aria-label={`Task ${t.key}`}
      className="panel-in fixed inset-y-0 right-0 z-20 flex w-full max-w-[34rem] flex-col border-l border-line bg-surface shadow-xl"
    >
      <CloseOnEscape href={closeHref} />
      <header className="px-5 pb-4 pt-4">
        <div className="flex items-center justify-between">
          <span className="font-mono text-meta text-faint">{t.key}</span>
          <Link href={closeHref} scroll={false} aria-label="Close" className="rounded-md px-2 py-1 text-muted hover:bg-raised">
            Close
          </Link>
        </div>
        <div className="mt-1 text-title font-semibold text-ink">
          <EditableText taskKey={t.key} field="title" value={t.title} canEdit={canEdit} />
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <StatusDot status={t.status} />
          <StatusSelect taskKey={t.key} status={t.status} disabled={!canMove} />
          <SourceMark locked={locked} />
          {locked && canMove && <ResumeAutoButton taskKey={t.key} />}
          {t.flags.untested && <Chip>Untested</Chip>}
          {t.flags.partialTests && <Chip>Partial tests</Chip>}
          {t.type === "question" && <Chip>Question</Chip>}
        </div>

        <details className="mt-2 text-meta text-muted">
          <summary className="cursor-pointer select-none text-accent">Why this status</summary>
          {locked ? (
            <p className="mt-1">Set by hand. Automatic moves stay off until someone picks Resume auto.</p>
          ) : evidence.length ? (
            <ul className="mt-1 space-y-0.5">
              {evidence.map((s) => (
                <li key={s.id}>
                  {signalText(s)}
                  {s.command && <code className="ml-1.5 font-mono text-faint">{s.command}</code>}
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-1">{t.status === "planned" ? "Planned; no agent work is linked yet." : "Work is under way and nothing has moved it further yet."}</p>
          )}
        </details>

        <div className="mt-3 flex items-center gap-2 text-meta text-muted">
          <Avatar name={t.ownerName} />
          <span>{t.ownerName ?? "CI"}</span>
          {t.contributors.filter((c) => c.userId !== t.ownerId).map((c) => (
            <span key={c.userId} className="flex items-center gap-1">
              <Avatar name={c.name} /> {c.name}
            </span>
          ))}
          {t.priority && <Chip>{t.priority}</Chip>}
          {t.dueDate && <span>Due {t.dueDate}</span>}
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <Section title="Summary">
          <EditableText taskKey={t.key} field="description" value={t.description} canEdit={canEdit} multiline placeholder="No description yet." className="text-body" />
          {t.suggestion && (
            <div className="mt-3 rounded-md bg-attn-bg p-3 text-body">
              <p className="text-meta font-medium text-attn">Suggested update</p>
              {t.suggestion.title && <p className="mt-1 font-medium">{t.suggestion.title}</p>}
              {t.suggestion.description && <p className="mt-1">{t.suggestion.description}</p>}
              {canEdit && <SuggestionButtons taskKey={t.key} />}
            </div>
          )}
          {t.acceptanceCriteria.length > 0 && (
            <div className="mt-3">
              <p className="mb-1 text-meta text-muted">Acceptance criteria</p>
              {t.acceptanceCriteria.map((c, i) => (
                <CriterionBox key={i} taskKey={t.key} index={i} text={c.text} done={c.done} canEdit={canEdit} />
              ))}
            </div>
          )}
        </Section>

        <Section
          title={`Prompts${t.turns.length ? ` · ${t.turns.length}` : ""}`}
          aside={!t.promptsVisible && t.turns.length > 0 ? <span className="text-meta text-faint">Hidden by team setting</span> : undefined}
        >
          {!t.turns.length ? (
            <p className="text-muted">No one has prompted an agent on this task yet.</p>
          ) : !t.promptsVisible ? (
            <p className="text-muted">
              {t.turns.length} {t.turns.length === 1 ? "prompt" : "prompts"}. The team shows summaries only; an admin can change that under Settings → Teams.
            </p>
          ) : (
            <ol className="space-y-2">
              {t.turns.map((x, i) => (
                <li key={x.id} className="grid grid-cols-[2rem_1fr] gap-2">
                  <span className="num pt-2 text-meta text-faint">{i + 1}</span>
                  <div>
                    <p className="whitespace-pre-wrap rounded-md bg-raised p-2 text-ink">{x.prompt ?? <span className="text-faint">(no text)</span>}</p>
                    <p className="mt-0.5 flex items-center gap-1.5 text-meta text-faint">
                      <HarnessBadge harness={x.harness} /> {x.userName ?? "Unattributed"} · {clock(x.at)}
                    </p>
                  </div>
                </li>
              ))}
            </ol>
          )}
        </Section>

        <Section title="Timeline" aside={!t.promptsVisible && t.turns.length > 0 ? <span className="text-meta text-faint">Prompts hidden by team setting</span> : undefined}>
          {(() => {
            const rows = timeline(t);
            if (!rows.length) return <p className="text-muted">Nothing has happened yet.</p>;
            return (
              <ol className="space-y-2">
                {rows.map((r) => (
                  <li key={`${r.type}-${r.id}`} className="grid grid-cols-[5.5rem_1fr] gap-2">
                    <time dateTime={r.at} className="num pt-px text-meta text-faint">{clock(r.at)}</time>
                    {r.type === "turn" ? (
                      <div>
                        <p className="flex items-center gap-1.5 text-muted">
                          <HarnessBadge harness={r.harness} /> {r.who ?? "Unattributed"} prompted
                        </p>
                        {r.prompt && <p className="mt-1 line-clamp-4 whitespace-pre-wrap rounded-md bg-raised p-2 text-ink">{r.prompt}</p>}
                      </div>
                    ) : r.type === "signal" ? (
                      <div>
                        <p className={r.failed ? "text-muted" : "text-ink"}>
                          {r.url ? <OutsideLink href={r.url} className="text-accent hover:underline">{r.text}</OutsideLink> : r.text}
                          {r.isEvidence && <span className="ml-1.5 text-meta text-faint">evidence</span>}
                        </p>
                        {r.detail && <code className="block truncate font-mono text-meta text-faint">{r.detail}</code>}
                      </div>
                    ) : (
                      <p className="text-muted">{r.text}</p>
                    )}
                  </li>
                ))}
              </ol>
            );
          })()}
        </Section>

        <Section title="Cost" aside={<span className="text-meta text-faint">{COST_STATE_LABEL[t.costState]}</span>}>
          {t.tokens.total === 0 ? (
            <p className="text-muted">No agent work is linked yet.</p>
          ) : (
            <>
              <p className="num text-title font-semibold">
                {money(t.cost)} <span className="text-body font-normal text-muted">· {tokens(t.tokens.total)} tokens</span>
              </p>
              <p className="num mt-0.5 text-meta text-muted">
                {tokens(t.tokens.input)} input · {tokens(t.tokens.cacheRead)} cache read · {tokens(t.tokens.cacheWrite)} cache write · {tokens(t.tokens.output)} output
              </p>
              <table className="num mt-3 w-full text-left text-body">
                <thead className="text-meta text-faint">
                  <tr>
                    <th className="pb-1 font-normal">Model</th>
                    <th className="pb-1 font-normal">Harness</th>
                    <th className="pb-1 text-right font-normal">Calls</th>
                    <th className="pb-1 text-right font-normal">Tokens</th>
                    <th className="pb-1 text-right font-normal">Cost</th>
                  </tr>
                </thead>
                <tbody>
                  {t.costBreakdown.map((b, i) => (
                    <tr key={i} className="border-t border-line">
                      <td className="py-1">{b.model ?? "unknown"}{b.subagent && <span className="ml-1 text-meta text-faint">subagent</span>}</td>
                      <td className="py-1 text-muted">{b.harness ? HARNESS_LABEL[b.harness] : "—"}</td>
                      <td className="py-1 text-right">{b.calls}</td>
                      <td className="py-1 text-right">{tokens(b.tokens)}</td>
                      <td className="py-1 text-right">{money(b.cost)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {t.contributors.length > 1 && (
                <ul className="num mt-3 space-y-0.5 text-body">
                  {t.contributors.map((c) => (
                    <li key={c.userId} className="flex justify-between">
                      <span>{c.name}</span>
                      <span>{money(c.cost)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </Section>

        <Section title="Links">
          {(t.toolsConnected || t.workItems.length > 0) && (
            <div className="mb-3">
              <p className="mb-1 text-meta text-muted">Work items</p>
              {t.workItems.length ? (
                <ul className="space-y-2">
                  {t.workItems.map((w) => (
                    <li key={w.workItemId} className="rounded-md bg-raised p-2 text-body">
                      <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <Link href={`/work-items/${w.workItemId}`} className="font-mono text-meta text-muted hover:text-ink">{w.reference}</Link>
                        <OutsideLink href={w.url} className="min-w-0 flex-1 truncate text-ink hover:underline">{w.title}</OutsideLink>
                        <span className="text-meta text-faint">{TOOL_LABEL[w.tool]}{w.statusLabel ? ` · ${w.statusLabel}` : ""}{w.deleted ? " · deleted" : ""}</span>
                      </p>
                      <p className="mt-1 flex flex-wrap items-center justify-between gap-2 text-meta text-muted">
                        <span>{w.how}</span>
                        {canEdit && (w.state === "suggested" ? <SuggestionControls taskKey={t.key} workItemId={w.workItemId} /> : <UnlinkControls taskKey={t.key} item={w} />)}
                      </p>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-muted">No work item in Jira, monday.com or GitHub is linked yet.</p>
              )}
              {canEdit && t.toolsConnected && <div className="mt-2"><LinkByReference taskKey={t.key} /></div>}
            </div>
          )}
          <dl className="grid grid-cols-[5.5rem_1fr] gap-x-2 gap-y-1.5 text-body">
            <dt className="text-muted">Repository</dt>
            <dd>{t.repo ?? "—"}</dd>
            <dt className="text-muted">Branches</dt>
            <dd className="font-mono text-meta">{t.branches.join(", ") || "—"}</dd>
            {prs.length > 0 && (
              <>
                <dt className="text-muted">Pull requests</dt>
                <dd>
                  {prs.map((u) => (
                    <OutsideLink key={u} href={u} className="block truncate text-accent hover:underline">{u.replace("https://github.com/", "")}</OutsideLink>
                  ))}
                </dd>
              </>
            )}
            <dt className="text-muted">Sessions</dt>
            <dd>
              {t.sessions.length ? (
                t.sessions.map((s) => (
                  <p key={s.sessionId} className="flex items-center gap-1.5">
                    <HarnessBadge harness={s.harness} />
                    <span>{s.userName ?? "Unattributed"}</span>
                    <span className="num text-meta text-faint">
                      {clock(s.firstCallAt)} · linked by {s.method}
                      {s.capturedBy === "hooks" ? " · captured through hooks" : ""}
                    </span>
                  </p>
                ))
              ) : (
                "—"
              )}
            </dd>
          </dl>
          <div className="mt-3 flex flex-wrap gap-2">
            <CopyButton label={t.sessions.length ? "Copy Claude Code command" : "Start in Claude Code"} text={`claude ${quoted}`} />
            <CopyButton label={t.sessions.length ? "Copy Codex command" : "Start in Codex"} text={`codex ${quoted}`} />
          </div>
        </Section>
      </div>
    </aside>
  );
}
