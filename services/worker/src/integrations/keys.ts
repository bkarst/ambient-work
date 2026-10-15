// Naming a Jira project Ambiently creates for a repository (spec/pms-integration.md § Projects and
// boards for each repository). Its key must differ from every board prefix in Ambiently and every key
// already on the site: a Jira key equal to a board's prefix makes the same key name two tasks, and
// the key guard then reads a branch as naming Jira's (spec: Disconnecting, and the key collision).

/** What a project or board Ambiently created carries in its description, so it is found again rather than made twice. */
export const containerMarker = (repo: string) => `Ambiently: ${repo}`;

/** The repository's own name, without its owner: `acme/payments-api` → `payments-api`. */
export const repoName = (repo: string) => repo.slice(repo.lastIndexOf("/") + 1);

/**
 * Keys to try for a repository's project, best first: its words' initials, then its first three to
 * five letters, then the first three with each of its later letters, then the first two with each
 * letter of the alphabet. Letters only (some sites allow no digits), 2 to 10 long, none in `avoid`.
 */
export function projectKeyCandidates(repo: string, avoid: Set<string>): string[] {
  const words = repoName(repo).split(/[^A-Za-z0-9]+/).map((w) => w.replace(/[^A-Za-z]/g, "").toUpperCase()).filter(Boolean);
  const letters = words.join("") || "PROJECT";
  const out: string[] = [];
  const add = (k: string) => {
    if (k.length >= 2 && k.length <= 10 && /^[A-Z]+$/.test(k) && !avoid.has(k) && !out.includes(k)) out.push(k);
  };
  if (words.length > 1) add(words.map((w) => w[0]).join("").slice(0, 10));
  for (const n of [3, 4, 5]) add(letters.slice(0, n));
  for (const c of letters.slice(3)) add(letters.slice(0, 3) + c);
  for (const c of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") add(letters.slice(0, 2) + c);
  for (const c of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") add(letters.slice(0, 3) + c);
  return out;
}
