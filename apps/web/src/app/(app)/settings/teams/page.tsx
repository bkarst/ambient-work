import Link from "next/link";
import { createTeamAction } from "@/app/settings-actions";
import { ActionForm } from "@/components/settings-form";
import { field, label } from "@/lib/form-styles";
import { settingsTeams } from "@/lib/settings-queries";
import { getViewer, isOrgAdmin } from "@/lib/viewer";

export default async function TeamsPage() {
  const viewer = await getViewer();
  const teams = await settingsTeams(viewer);
  return (
    <>
      <section aria-label="Teams">
        <h1 className="text-title font-semibold">Teams</h1>
        <p className="mt-1 text-muted">A task belongs to the team mapped to the repository the work happened in. Each team sets its own rules.</p>
        <ul className="mt-3 rounded-xl border border-line bg-surface p-1">
          {teams.map((t) => (
            <li key={t.id}>
              <Link href={`/settings/teams/${t.keyPrefix}`} className="flex items-center gap-3 rounded-lg px-3 py-2 hover:bg-raised">
                <span className="w-16 shrink-0 font-mono text-meta text-faint">{t.keyPrefix}</span>
                <span className="min-w-0 flex-1 truncate text-ink">{t.name}</span>
                <span className="num text-meta text-muted">
                  {t.members} {t.members === 1 ? "member" : "members"} · {t.repos} {t.repos === 1 ? "repository" : "repositories"}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </section>
      {isOrgAdmin(viewer) && (
        <section aria-label="New team" className="rounded-xl border border-line bg-surface p-4">
          <h2 className="mb-3 text-title font-semibold">Create a team</h2>
          <ActionForm action={createTeamAction} submit="Create team" primary>
            <div className="grid gap-3 sm:grid-cols-3">
              <label className={label}>
                Name
                <input name="name" required maxLength={60} placeholder="Payments" className={field} />
              </label>
              <label className={label}>
                Key prefix, as in PAY-142
                <input name="keyPrefix" required maxLength={10} placeholder="PAY" className={`${field} uppercase`} />
              </label>
              <label className={label}>
                LiteLLM team ID (optional)
                <input name="litellmTeamId" maxLength={200} className={field} />
              </label>
            </div>
          </ActionForm>
        </section>
      )}
    </>
  );
}
