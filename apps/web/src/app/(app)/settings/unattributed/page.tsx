import { attributeAction } from "@/app/settings-actions";
import { ActionForm } from "@/components/settings-form";
import { cell, label } from "@/lib/form-styles";
import { ago, money } from "@/lib/format";
import { unattributedGroups } from "@/lib/settings-queries";
import { getViewer } from "@/lib/viewer";

export default async function UnattributedPage() {
  const viewer = await getViewer();
  const { groups, people, teams } = await unattributedGroups(viewer);
  return (
    <section aria-label="Unattributed activity">
      <h1 className="text-title font-semibold">Unattributed</h1>
      <p className="mt-1 text-muted">
        Agent calls that arrived with no person behind them. They are counted, but they are on nobody&rsquo;s board. Say whose they are and the past calls,
        sessions and tasks become that person&rsquo;s, as will everything the same key or user sends from now on.
      </p>
      {groups.length ? (
        <ul className="mt-3 rounded-xl border border-line bg-surface px-4 py-1">
          {groups.map((g) => (
            <li key={`${g.account?.provider}|${g.account?.id}|${g.litellmUserId}|${g.keyHash}|${g.teamId}`} className="border-b border-line py-3 last:border-0">
              <p className="text-ink">
                {g.account ? (
                  <>{g.account.provider === "anthropic" ? "Claude" : "ChatGPT"} account <span className="font-mono">{g.account.id.slice(0, 13)}…</span></>
                ) : g.litellmUserId ? (
                  <>LiteLLM user <span className="font-mono">{g.litellmUserId}</span></>
                ) : (
                  <>A key with no user <span className="font-mono text-muted">{g.keyHash ? g.keyHash.slice(0, 12) : "and no hash"}</span></>
                )}
                {g.teamName && <span className="text-muted"> on {g.teamName}</span>}
              </p>
              <p className="num mt-0.5 text-meta text-muted">
                {g.calls} {g.calls === 1 ? "call" : "calls"} in {g.sessions} {g.sessions === 1 ? "session" : "sessions"} · {money(g.cost)} estimated · last {ago(new Date(g.lastAt).toISOString())}
                {g.repos.length > 0 && <> · {g.repos.join(", ")}</>}
              </p>
              {!g.mappable && (
                <p className="mt-1 text-meta text-muted">These calls came in on a shared key and report no account, so they cannot be tied to one person.</p>
              )}
              {g.mappable && (
                <ActionForm
                  action={attributeAction.bind(null, { account: g.account, litellmUserId: g.litellmUserId, keyHash: g.keyHash })}
                  submit="Attribute"
                  className="mt-2 flex flex-wrap items-end gap-3"
                >
                  <label className={label}>
                    Person
                    <select name="userId" required defaultValue="" className={cell}>
                      <option value="" disabled>Choose…</option>
                      {people.map((p) => (
                        <option key={p.id} value={p.id}>{p.name} ({p.email})</option>
                      ))}
                    </select>
                  </label>
                  <label className={label}>
                    Team
                    <select name="teamId" required defaultValue={g.teamId ?? ""} className={cell}>
                      <option value="" disabled>Choose…</option>
                      {teams.map((t) => (
                        <option key={t.id} value={t.id}>{t.name}</option>
                      ))}
                    </select>
                  </label>
                </ActionForm>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-3 rounded-xl border border-dashed border-line px-3 py-6 text-muted">Nothing is waiting. Every call so far belongs to someone.</p>
      )}
    </section>
  );
}
