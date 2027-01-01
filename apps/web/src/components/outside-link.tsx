// A link to another site, such as a pull request or a Jira issue. The sample data's lead nowhere: its
// repositories and its Jira site are made up, and a name like theirs could belong to someone. So there
// the same words are shown, and nothing can be clicked.
import { SAMPLE_ORG_ID } from "@ambiently/db/constants";
import { getViewer } from "@/lib/viewer";

export async function OutsideLink({ href, className = "", children }: { href: string; className?: string; children: React.ReactNode }) {
  if ((await getViewer()).orgId === SAMPLE_ORG_ID) return <span title="Sample data: this would open the real page" className={className.replace(/\b(hover:underline|text-accent)\b/g, "")}>{children}</span>;
  return <a href={href} className={className}>{children}</a>;
}
