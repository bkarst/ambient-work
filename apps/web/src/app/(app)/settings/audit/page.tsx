import { notFound } from "next/navigation";
import { clock } from "@/lib/format";
import { auditEntries } from "@/lib/settings-queries";
import { getViewer, isOrgAdmin } from "@/lib/viewer";

const ACTIONS: Record<string, string> = {
  "team.create": "created the team",
  "team.update": "changed the settings of",
  "team.prompt_visibility": "changed who can read prompts in",
  "team.repo.add": "mapped a repository to",
  "team.repo.remove": "unmapped a repository from",
  "team.member.add": "added a member to",
  "team.member.role": "changed a member's role in",
  "team.member.remove": "removed a member from",
  "person.create": "added",
  "person.org_role": "changed the org role of",
  "person.disable": "disabled",
  "person.enable": "enabled",
  "person.litellm_user": "changed the LiteLLM user of",
  "attribution.map": "attributed unknown activity to",
  "task.status.manual": "moved",
  "task.visibility": "changed the visibility of",
  "prompt.view": "read the prompts of",
  "org.kill_switch.on": "turned the kill switch on for",
  "org.kill_switch.off": "turned the kill switch off for",
};

function detail(details: unknown): string {
  if (!details || typeof details !== "object") return "";
  return Object.entries(details as Record<string, unknown>)
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : String(v)}`)
    .join(" · ");
}

export default async function AuditPage() {
  const viewer = await getViewer();
  if (!isOrgAdmin(viewer)) notFound();
  const entries = await auditEntries(viewer);
  return (
    <section aria-label="Audit log">
      <h1 className="text-title font-semibold">Audit log</h1>
      <p className="mt-1 text-muted">Membership and role changes, privacy settings, manual status changes and every time someone read raw prompts. Newest first.</p>
      {entries.length ? (
        <ul className="mt-3 rounded-xl border border-line bg-surface px-4 py-1">
          {entries.map((e) => (
            <li key={e.id} className="flex gap-3 border-b border-line py-2 last:border-0">
              <time dateTime={e.at.toISOString()} className="num w-32 shrink-0 text-meta text-faint">
                {e.at.toISOString().slice(0, 10)} {clock(e.at.toISOString())}
              </time>
              <p className="min-w-0 flex-1">
                <span className="text-ink">{e.actor ?? "From the command line, someone"}</span>{" "}
                <span className="text-muted">{ACTIONS[e.action] ?? e.action}</span> <span className="text-ink">{e.target}</span>
                {detail(e.details) && <span className="block text-meta text-muted">{detail(e.details)}</span>}
              </p>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-3 rounded-xl border border-dashed border-line px-3 py-6 text-muted">Nothing has been recorded yet.</p>
      )}
    </section>
  );
}
