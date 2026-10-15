// Reading references to work items out of text (spec/pms-integration.md § One integration, two
// adapters, step 3): Jira keys, monday.com item ids and GitHub issue numbers, from branch names,
// commit messages, pull request titles and bodies, and prompts. Pure functions; what a reference
// turns out to name is the association step's business (associate.ts).

export type ReferenceKind = "jira" | "monday" | "github";

export interface Reference {
  kind: ReferenceKind;
  /** `PAY-142`; a monday.com item id; `#123` or `owner/repo#123` as written. */
  reference: string;
  /** For Jira the project key; for GitHub a repository when the reference named one. */
  scope: string | null;
}

/** A key may be followed by an underscore in a branch name (`pay-142_retry`), which `\b` would not allow. */
const JIRA_KEY = /\b([A-Za-z][A-Za-z0-9]{1,9})-(\d+)(?![A-Za-z0-9])/g;
/** monday.com item ids are long numbers; shorter ones are pull request numbers, ports, counts. */
const MONDAY_ID = /(?<![\w.#/-])(\d{7,16})(?![\w.-])/g;
const GITHUB_ISSUE = /(?:^|[^\w/])(?:([\w.-]+\/[\w.-]+))?#(\d+)\b/g;
/** GitHub's closing keywords, which link a pull request to the issue it closes. */
const CLOSING = /\b(?:close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved)\b[:\s]+((?:[\w.-]+\/[\w.-]+)?#\d+)/gi;

/**
 * Jira keys in the text whose project key is one of `projects` (uppercased). Branch names are
 * lowercase by convention, so matching ignores case and the key is returned uppercased.
 */
export function jiraKeysIn(text: string | null | undefined, projects: ReadonlySet<string>): Reference[] {
  if (!text || !projects.size) return [];
  const out = new Map<string, Reference>();
  for (const m of text.matchAll(JIRA_KEY)) {
    const project = m[1].toUpperCase();
    if (!projects.has(project)) continue;
    const reference = `${project}-${m[2]}`;
    out.set(reference, { kind: "jira", reference, scope: project });
  }
  return [...out.values()];
}

/** Numbers long enough to be monday.com item ids. Every one is looked up: a number alone is weak evidence. */
export function mondayIdsIn(text: string | null | undefined): Reference[] {
  if (!text) return [];
  const out = new Map<string, Reference>();
  for (const m of text.matchAll(MONDAY_ID)) out.set(m[1], { kind: "monday", reference: m[1], scope: null });
  return [...out.values()];
}

/** `#123` and `owner/repo#123`. A bare `#123` is scoped to the repository the text came from, which the caller knows. */
export function githubIssuesIn(text: string | null | undefined): Reference[] {
  if (!text) return [];
  const out = new Map<string, Reference>();
  for (const m of text.matchAll(GITHUB_ISSUE)) {
    const reference = `${m[1] ? `${m[1]}` : ""}#${m[2]}`;
    out.set(reference, { kind: "github", reference, scope: m[1] ?? null });
  }
  return [...out.values()];
}

/** The issues a pull request body says it closes, by GitHub's keywords. */
export function closingReferencesIn(body: string | null | undefined): Reference[] {
  if (!body) return [];
  const out = new Map<string, Reference>();
  for (const m of body.matchAll(CLOSING)) {
    const ref = m[1];
    const slash = ref.indexOf("#");
    out.set(ref, { kind: "github", reference: ref, scope: slash > 0 ? ref.slice(0, slash) : null });
  }
  return [...out.values()];
}

/** The title and body `gh pr create` was given, as far as the command line shows them. */
export function pullRequestTextIn(command: string): { title: string | null; body: string | null } {
  const title = /--title[= ]+(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+))/.exec(command);
  const body = /--body[= ]+(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+))/.exec(command);
  const pick = (m: RegExpExecArray | null) => (m ? (m[1] ?? m[2] ?? m[3]).replace(/\\"/g, '"') : null);
  return { title: pick(title), body: pick(body) };
}

/** The message `git commit` was given, as far as the command line shows it. */
export function commitMessageIn(command: string): string | null {
  // `-m`, or `-am` and the like: the message is the next argument.
  const m = /(?:^|\s)-[a-zA-Z]*m[= ]+(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+))/.exec(command);
  return m ? (m[1] ?? m[2] ?? m[3]).replace(/\\"/g, '"') : null;
}
