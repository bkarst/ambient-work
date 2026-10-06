import { notFound } from "next/navigation";
import { createPersonAction, updatePersonAction } from "@/app/settings-actions";
import { ActionForm } from "@/components/settings-form";
import { cell, field, label } from "@/lib/form-styles";
import { people } from "@/lib/settings-queries";
import { getViewer, isOrgAdmin } from "@/lib/viewer";

export default async function PeoplePage() {
  const viewer = await getViewer();
  if (!isOrgAdmin(viewer)) notFound();
  const { people: list, teams } = await people(viewer);
  return (
    <>
      <section aria-label="People">
        <h1 className="text-title font-semibold">People</h1>
        <p className="mt-1 text-muted">
          Agent traffic is tied to a person through their LiteLLM user ID. Until sign-in through your identity provider is set up, people are added here by hand.
        </p>
        <ul className="mt-3 rounded-xl border border-line bg-surface px-4 py-1">
          {list.map((p) => (
            <li key={p.id} className="border-b border-line py-3 last:border-0">
              <ActionForm action={updatePersonAction.bind(null, p.id)} className="flex flex-wrap items-end gap-3">
                <label className={`${label} min-w-40 flex-1`}>
                  {p.email}
                  <input name="name" required maxLength={100} defaultValue={p.name} aria-label={`Name of ${p.email}`} className={cell} />
                </label>
                <label className={label}>
                  LiteLLM user ID
                  <input name="litellmUserId" maxLength={200} defaultValue={p.litellmUserId ?? ""} className={`${cell} w-36 font-mono`} />
                </label>
                <label className={label}>
                  Org role
                  <select name="orgRole" defaultValue={p.orgRole ?? ""} className={cell}>
                    <option value="">None</option>
                    <option value="viewer">Viewer</option>
                    <option value="admin">Admin</option>
                    <option value="owner">Owner</option>
                  </select>
                </label>
                <label className="flex h-8 items-center gap-1.5 text-body text-ink">
                  <input type="checkbox" name="disabled" defaultChecked={p.disabled} /> Disabled
                </label>
              </ActionForm>
              <p className="mt-1 text-meta text-faint">{p.teams.length ? p.teams.join(" · ") : "In no team"}</p>
            </li>
          ))}
        </ul>
      </section>
      <section aria-label="New person" className="rounded-xl border border-line bg-surface p-4">
        <h2 className="mb-3 text-title font-semibold">Add a person</h2>
        <ActionForm action={createPersonAction} submit="Add person" primary>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className={label}>
              Name
              <input name="name" required maxLength={100} className={field} />
            </label>
            <label className={label}>
              Email
              <input name="email" type="email" required className={field} />
            </label>
            <label className={label}>
              LiteLLM user ID (optional)
              <input name="litellmUserId" maxLength={200} className={`${field} font-mono`} />
            </label>
            <label className={label}>
              Team
              <select name="defaultTeamId" defaultValue="" className={field}>
                <option value="">None yet</option>
                {teams.map((t) => (
                  <option key={t.id} value={t.id}>{t.name}</option>
                ))}
              </select>
            </label>
          </div>
        </ActionForm>
      </section>
    </>
  );
}
