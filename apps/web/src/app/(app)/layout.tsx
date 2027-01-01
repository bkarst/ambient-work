import { user } from "@ambiently/db";
import { SAMPLE_ORG_ID } from "@ambiently/db/constants";
import { asc, eq } from "drizzle-orm";
import { switchDevUserAction } from "@/app/actions";
import { DevSignInNotice } from "@/components/dev-sign-in-notice";
import { LiveRefresh } from "@/components/live-refresh";
import { AutoSubmitSelect, Nav } from "@/components/sidebar";
import Link from "next/link";
import { redirect } from "next/navigation";
import { dashboardOnly } from "@/lib/dashboard-only";
import { db } from "@/lib/db";
import { orgExists } from "@/lib/first-run";
import { trackingPaused } from "@/lib/queries";
import { AccessError, devAuthEnabled, getViewer, seesSettings, type Viewer } from "@/lib/viewer";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  // A deployment nobody has set up yet has one page to show.
  if (!(await orgExists())) redirect("/welcome");
  let viewer: Viewer;
  try {
    viewer = await getViewer();
  } catch (err) {
    if (!(err instanceof AccessError)) throw err;
    return (
      <main className="mx-auto max-w-md px-6 py-24">
        <h1 className="text-title font-semibold">Ambiently</h1>
        <p className="mt-2 text-muted">{err.message}.</p>
      </main>
    );
  }
  const paused = await trackingPaused(viewer);
  const everyone = devAuthEnabled()
    ? await db.select({ id: user.id, name: user.name, orgRole: user.orgRole }).from(user).where(eq(user.orgId, viewer.orgId)).orderBy(asc(user.name))
    : [];
  return (
    <div className="flex h-full">
      <aside className="flex w-44 shrink-0 flex-col border-r border-line bg-surface px-3 py-4">
        <p className="mb-4 px-2.5 text-title font-semibold tracking-tight">Ambiently</p>
        <Nav settings={seesSettings(viewer)} />
        <div className="mt-auto px-2.5 text-meta text-muted">
          {everyone.length > 0 ? (
            <form action={switchDevUserAction}>
              <label className="flex flex-col gap-1">
                Viewing as (dev)
                <AutoSubmitSelect name="userId" defaultValue={viewer.id} className="rounded-md border border-line bg-surface px-1.5 py-1 text-body text-ink">
                  {everyone.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.name}{u.orgRole ? ` (org ${u.orgRole})` : ""}
                    </option>
                  ))}
                </AutoSubmitSelect>
              </label>
            </form>
          ) : (
            <p>{viewer.name}</p>
          )}
        </div>
      </aside>
      <main className="flex min-w-0 flex-1 flex-col">
        <DevSignInNotice />
        {viewer.orgId === SAMPLE_ORG_ID && (
          <p role="note" className="border-b border-line bg-raised px-6 py-2 text-meta text-ink">
            You are looking at sample data: a made-up company, with nothing real in it.{" "}
            <Link href="/welcome" className="text-accent hover:underline">Set up your own org</Link> to replace it.
          </p>
        )}
        {dashboardOnly() && (
          <p role="note" className="border-b border-line bg-raised px-6 py-2 text-meta text-ink">
            Dashboard only: this is what was already recorded. No agent&apos;s work comes in, and nothing is summarized or synced, while{" "}
            <span className="font-mono">AMBIENT_DASHBOARD_ONLY</span> is on.
          </p>
        )}
        {paused && (
          <p role="status" className="border-b border-line bg-attn-bg px-6 py-2 text-meta text-attn">
            Tracking is paused. Agent calls are still recorded with their cost, but they are not becoming tasks, and nothing on the boards moves on its own.
          </p>
        )}
        {children}
      </main>
      <LiveRefresh />
    </div>
  );
}
