import type { Metadata } from "next";
import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { DevSignInNotice } from "@/components/dev-sign-in-notice";
import { CopyButton } from "@/components/panel-controls";
import { ActionForm } from "@/components/settings-form";
import { dashboardOnly } from "@/lib/dashboard-only";
import { installCommand } from "@/lib/enrollment";
import { orgExists, repoProposals } from "@/lib/first-run";
import { cell, field, label } from "@/lib/form-styles";
import { sampleOffered, showingSample } from "@/lib/sample";
import { getViewer, isOrgAdmin } from "@/lib/viewer";
import { createOrgAction, loadSampleAction, mapReposAction } from "./actions";

export const metadata: Metadata = { title: "Welcome" };

const card = "rounded-xl border border-line bg-surface p-5";

function CreateOrg({ replacesSample }: { replacesSample: boolean }) {
  return (
    <section aria-label="Create your org" className={card}>
      <h2 className="text-title font-semibold">Create your org</h2>
      <p className="mb-4 mt-1 text-muted">
        {replacesSample
          ? "This deletes the sample data, with anything you tried out in it. You become the owner; everyone else is added as their agents connect."
          : "Nothing is set up yet. You become the owner; everyone else is added as their agents connect."}
      </p>
      <ActionForm action={createOrgAction} submit="Create" primary>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className={`${label} sm:col-span-2`}>
            Org name
            <input name="orgName" required maxLength={80} autoFocus placeholder="Acme" className={field} />
          </label>
          <label className={label}>
            Your name
            <input name="name" required maxLength={100} className={field} />
          </label>
          <label className={label}>
            Your work email
            <input name="email" type="email" required className={field} />
          </label>
          <label className={label}>
            First team
            <input name="teamName" required maxLength={60} placeholder="Engineering" className={field} />
          </label>
          <label className={label}>
            Its key prefix, as in ENG-142
            <input name="keyPrefix" required maxLength={10} placeholder="ENG" className={`${field} uppercase`} />
          </label>
        </div>
      </ActionForm>
    </section>
  );
}

function ExploreSample() {
  return (
    <section aria-label="Look around first" className={card}>
      <h2 className="text-title font-semibold">Or look around first</h2>
      <p className="mb-4 mt-1 text-muted">
        Opens the dashboard on a made-up company: four teams and about 60 tasks, from planned to deployed, with their summaries, costs and history.
        Nothing in it is real, no model is called, and creating your org later removes it.
      </p>
      <ActionForm action={loadSampleAction} submit="Explore with sample data" pendingLabel="Loading, about 15 seconds…" />
    </section>
  );
}

export default async function WelcomePage() {
  const sample = await showingSample();
  if (sample || !(await orgExists())) {
    return (
      <main className="mx-auto flex w-full max-w-2xl flex-col gap-6 px-6 py-16">
        <DevSignInNotice framed />
        <h1 className="text-title font-semibold">Welcome to Ambiently</h1>
        <CreateOrg replacesSample={sample} />
        {sample ? (
          <p>
            <Link href="/" className="text-accent">Back to the sample data</Link>
          </p>
        ) : (
          sampleOffered() && <ExploreSample />
        )}
      </main>
    );
  }

  const viewer = await getViewer();
  // The remaining steps change the org's settings, so they are its admins' to take.
  if (!isOrgAdmin(viewer)) redirect("/");
  const h = await headers();
  const origin = process.env.AMBIENT_DASHBOARD_URL || `${h.get("x-forwarded-proto") ?? "http"}://${h.get("host")}`;
  const [{ proposals, unnamed }, command] = [await repoProposals(viewer), installCommand(origin)];

  return (
    <main className="mx-auto flex w-full max-w-2xl flex-col gap-6 px-6 py-16">
      <DevSignInNotice framed />
      <header>
        <h1 className="text-title font-semibold">Welcome to Ambiently</h1>
        <p className="mt-1 text-muted">Two things get the first task onto a board.</p>
      </header>

      <section aria-label="Connect a machine" className={card}>
        <h2 className="text-title font-semibold">1. Connect a machine</h2>
        {dashboardOnly() ? (
          <p className="mt-1 text-muted">
            This dashboard runs on its own, so there is nothing to connect a machine to while <span className="font-mono">AMBIENT_DASHBOARD_ONLY</span> is on.
          </p>
        ) : command ? (
          <>
            <p className="mb-3 mt-1 text-muted">
              Run this where you use Claude Code or Codex, and send the same line to your team. Each person is added to the org the first time they run it.
            </p>
            <pre className="overflow-x-auto rounded-md border border-line bg-raised px-3 py-2 font-mono text-meta text-ink">{command}</pre>
            <div className="mt-3">
              <CopyButton label="Copy command" text={command} />
            </div>
          </>
        ) : (
          <p className="mt-1 text-muted">
            Set <span className="font-mono">AMBIENT_ENROLLMENT_TOKEN</span> on the dashboard to get the one-line install command.
          </p>
        )}
      </section>

      <section aria-label="Repositories" className={card}>
        <h2 className="text-title font-semibold">2. Say which team each repository belongs to</h2>
        {proposals.length ? (
          <>
            <p className="mb-3 mt-1 text-muted">
              The router has already seen work in these. A task belongs to the team its repository is mapped to; each is set to the team that did most of the work there.
            </p>
            <ActionForm action={mapReposAction} submit="Map repositories">
              <ul>
                {proposals.map((p) => (
                  <li key={p.repo} className="flex items-center gap-3 border-b border-line py-1.5 last:border-0">
                    <span className="min-w-0 flex-1 truncate font-mono text-body text-ink">{p.repo}</span>
                    <span className="num text-meta text-muted">{p.sessions} {p.sessions === 1 ? "session" : "sessions"}</span>
                    <select name={`repo:${p.repo}`} defaultValue={p.teamId ?? ""} aria-label={`Team for ${p.repo}`} className={cell}>
                      <option value="">Leave unmapped</option>
                      {viewer.teams.map((t) => (
                        <option key={t.id} value={t.id}>{t.name}</option>
                      ))}
                    </select>
                  </li>
                ))}
              </ul>
            </ActionForm>
          </>
        ) : (
          <p className="mt-1 text-muted">
            No unmapped repository has been seen yet. Once agents are connected, come back here, or map repositories under Settings.
            {unnamed > 0 && ` ${unnamed} ${unnamed === 1 ? "session was" : "sessions were"} in a directory whose repository is not known yet.`}
          </p>
        )}
        <p className="mt-3 text-meta text-muted">
          More teams, their members and their rules are under <Link href="/settings/teams" className="text-accent">Settings</Link>.
        </p>
      </section>

      <p>
        <Link href="/board" className="text-accent">Open the board</Link>
      </p>
    </main>
  );
}
