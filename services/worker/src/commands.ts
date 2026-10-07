// Classifies one shell command line an agent ran: is it a test run, a commit, a push, a PR, a deploy,
// or just reading? Deliberately conservative; a wrong forward status move costs the most trust.

export interface CommandRules {
  /** Extra regex sources that count as a full test run. */
  testCommands: string[];
  /** Regex sources that count as a production deploy. */
  deployCommands: string[];
}

export interface CommandFacts {
  test: { partial: boolean; runner: string } | null;
  commit: boolean;
  push: boolean;
  prCreate: boolean;
  prMerge: boolean;
  deploy: boolean;
  /** Branch created or switched to with -b / -c. */
  branch: string | null;
  /** Files the command writes through redirection, `tee` or `sed -i`: how some agents edit. */
  writes: string[];
  /** Every segment only inspects state. */
  readOnly: boolean;
  /** The classified segment was piped, so the exit code belongs to something else. */
  piped: boolean;
}

const READ_ONLY = new Set([
  "ls", "cat", "head", "tail", "grep", "rg", "find", "fd", "pwd", "echo", "wc", "which", "tree", "stat", "file", "du",
  "df", "env", "date", "whoami", "jq", "sort", "uniq", "cut", "diff", "less", "more", "type", "printenv", "true", "cd",
  "test", "[", "basename", "dirname", "realpath", "nl", "column",
]);
const READ_ONLY_GIT = /^git( -C \S+)? (status|log|diff|show|branch|remote|rev-parse|blame|ls-files|fetch|describe|shortlog|reflog|stash list|config --get)\b/;
const READ_ONLY_GH = /^gh (pr|issue|run|repo|release|workflow) (view|list|status|checks|diff)\b/;

const WRAPPERS = /^(sudo|time|command|exec|npx|bunx|pnpm exec|pnpm dlx|yarn exec|uv run|poetry run|pipenv run|bundle exec|dotenv --|env) +/;

type Partial = (args: string[]) => boolean;
const positional = (args: string[]) => args.filter((a) => !a.startsWith("-"));
const hasFlag = (args: string[], ...flags: string[]) =>
  args.some((a) => flags.some((f) => a === f || a.startsWith(`${f}=`)));

const RUNNERS: { name: string; re: RegExp; partial: Partial }[] = [
  {
    name: "pytest",
    re: /^(python3?(\.\d+)? -m )?pytest\b(.*)$/,
    partial: (a) => hasFlag(a, "-k", "-m", "--lf", "--last-failed") || a.some((x) => /\.py\b|::/.test(x)),
  },
  {
    name: "unittest",
    re: /^python3?(\.\d+)? -m unittest\b(.*)$/,
    partial: (a) => {
      // `discover -s dir -p pattern` is still the whole suite; a named module, class or -k is not.
      const rest = a.filter((x, i) => !/^(-s|-p|-t|--start-directory|--pattern|--top-level-directory)$/.test(a[i - 1] ?? ""));
      return hasFlag(rest, "-k") || positional(rest).some((x) => x !== "discover");
    },
  },
  {
    name: "js",
    re: /^(?:npm|pnpm|yarn|bun)(?: run)? test(?::[\w:-]+)?\b(.*)$|^(?:(?:pnpm|yarn|bun) )?(?:vitest|jest)\b(.*)$/,
    partial: (a) =>
      hasFlag(a, "-t", "--testNamePattern", "--grep", "-g", "--filter") ||
      positional(a).some((x) => x !== "run" && x !== "--"),
  },
  {
    name: "go",
    re: /^go test\b(.*)$/,
    partial: (a) => hasFlag(a, "-run") || !positional(a).some((x) => x.endsWith("/...")),
  },
  {
    name: "cargo",
    re: /^cargo (?:nextest run|test)\b(.*)$/,
    partial: (a) => {
      const own = a.includes("--") ? a.slice(0, a.indexOf("--")) : a;
      return hasFlag(own, "-p", "--package", "--test", "--lib", "--bin") || positional(own).length > 0;
    },
  },
  { name: "rspec", re: /^rspec\b(.*)$/, partial: (a) => positional(a).length > 0 || hasFlag(a, "-e", "--example") },
  { name: "jvm", re: /^(?:mvn|\.\/mvnw|gradle|\.\/gradlew)\b(.*\b(?:test|verify|check)\b.*)$/, partial: (a) => a.some((x) => /^-Dtest=|^--tests$/.test(x)) },
  { name: "dotnet", re: /^dotnet test\b(.*)$/, partial: (a) => hasFlag(a, "--filter") },
  { name: "make", re: /^(?:make|just|task) (?:test|check)\b(.*)$/, partial: () => false },
  { name: "other", re: /^(?:tox|nox|phpunit|mix test|swift test|flutter test|dart test|deno test|bun test)\b(.*)$/, partial: (a) => positional(a).length > 0 },
];

/** Drops heredoc bodies, which are file contents and must not be read as commands. */
function stripHeredocs(command: string): string {
  if (!command.includes("<<")) return command;
  const out: string[] = [];
  let until: { word: string; dash: boolean } | null = null;
  for (const line of command.split("\n")) {
    if (until) {
      if ((until.dash ? line.trim() : line) === until.word) until = null;
      continue;
    }
    out.push(line);
    const m = /<<(-?)\s*(['"]?)([A-Za-z_][\w.]*)\2/.exec(line.replace(/<<</g, ""));
    if (m) until = { word: m[3], dash: m[1] === "-" };
  }
  return out.join("\n");
}

// Redirect targets that are scratch output rather than part of the work.
const SCRATCH = /^(\/dev\/|\/tmp\/|\/private\/tmp\/|\/var\/)|\.(log|out|tmp)$/;

function writtenFiles(segment: string): string[] {
  const bare = segment.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""');
  const files = [...bare.matchAll(/(?<![0-9&<>])>>?\s*([^\s&|;<>()"]+)/g)].map((m) => m[1]);
  for (const piece of bare.split("|")) {
    const tee = /^\s*tee\s+(?:-a\s+)?([^\s-][^\s]*)/.exec(piece);
    if (tee) files.push(tee[1]);
  }
  const sed = /^(?:sed|perl)\s+.*-(?:i|pi)\S*\s.*\s([^\s-]\S*)\s*$/.exec(bare.split("|")[0].trim());
  if (sed) files.push(sed[1]);
  return files.filter((f) => !SCRATCH.test(f));
}

/** Splits on `&&`, `||`, `;` and newlines, ignoring separators inside quotes. */
function segments(command: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote && command[i - 1] !== "\\") quote = null;
      cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ";" || ch === "\n" || ((ch === "&" || ch === "|") && command[i + 1] === ch)) {
      out.push(cur);
      cur = "";
      if (ch !== ";" && ch !== "\n") i++;
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

function normalize(segment: string): { text: string; piped: boolean } {
  let text = segment.replace(/^\(+\s*/, "");
  for (let changed = true; changed; ) {
    changed = false;
    const env = /^[A-Za-z_][A-Za-z0-9_]*=("[^"]*"|'[^']*'|\S*) +/.exec(text);
    const wrap = env ?? WRAPPERS.exec(text);
    if (wrap) {
      text = text.slice(wrap[0].length);
      changed = true;
    }
  }
  const pipe = text.search(/(?<![|>])\|(?!\|)/);
  const piped = pipe >= 0;
  if (piped) text = text.slice(0, pipe).trim();
  return { text: text.replace(/\s+\d?>(?:&\d|\S+|\s+\S+)/g, "").trim(), piped };
}

function compile(sources: string[]): RegExp[] {
  const out: RegExp[] = [];
  for (const source of sources) {
    try {
      out.push(new RegExp(source));
    } catch {
      // a bad admin-supplied pattern must not stop the pipeline
    }
  }
  return out;
}

export function analyzeCommand(command: string, rules: CommandRules = { testCommands: [], deployCommands: [] }): CommandFacts {
  const facts: CommandFacts = {
    test: null, commit: false, push: false, prCreate: false, prMerge: false, deploy: false,
    branch: null, writes: [], readOnly: true, piped: false,
  };
  const customTests = compile(rules.testCommands);
  const deploys = compile(rules.deployCommands);

  for (const raw of segments(stripHeredocs(command))) {
    const { text, piped } = normalize(raw);
    if (!text) continue;
    let matched = false;
    const written = writtenFiles(raw);
    if (written.length) {
      facts.writes.push(...written);
      facts.readOnly = false;
    }

    if (deploys.some((re) => re.test(text))) {
      facts.deploy = matched = true;
    } else if (customTests.some((re) => re.test(text))) {
      facts.test ??= { partial: false, runner: "custom" };
      matched = true;
    } else {
      for (const runner of RUNNERS) {
        const m = runner.re.exec(text);
        if (!m) continue;
        const args = (m.slice(1).filter((g) => g !== undefined).pop() ?? "").trim().split(/\s+/).filter(Boolean);
        const found = { partial: runner.partial(args), runner: runner.name };
        // A full run anywhere in the line outranks a partial one.
        if (!facts.test || (facts.test.partial && !found.partial)) facts.test = found;
        matched = true;
        break;
      }
    }
    if (matched) {
      facts.piped ||= piped;
      facts.readOnly = false;
      continue;
    }

    // Claude Code writes commit messages as `-m "$(cat <<'EOF' … EOF)"`, which leaves a newline in the line.
    const git = /^git(?: -C \S+)? (\S+)([\s\S]*)$/.exec(text);
    if (git?.[1] === "commit") facts.commit = true;
    else if (git?.[1] === "push") facts.push = true;
    else if (git && (git[1] === "checkout" || git[1] === "switch")) {
      facts.branch = /(?:^| )-(?:b|B|c|C) (\S+)/.exec(git[2])?.[1] ?? facts.branch;
    } else if (/^gh pr create\b/.test(text)) facts.prCreate = true;
    else if (/^gh pr merge\b/.test(text)) facts.prMerge = true;

    const word = text.split(/\s+/)[0];
    if (!(READ_ONLY.has(word) || READ_ONLY_GIT.test(text) || READ_ONLY_GH.test(text))) facts.readOnly = false;
  }
  return facts;
}

/**
 * Test output that positively reports a pass. Only consulted when no exit code is available, which
 * is the norm for agents that run commands from scripts and print whatever they choose.
 */
export function outputShowsPass(output: string): boolean {
  return (
    /^OK\b/m.test(output) ||
    /\b[1-9]\d* (passed|passing)\b/.test(output) ||
    /^(ok|PASS)\s/m.test(output) ||
    /\btest result: ok\b/.test(output)
  );
}

/** Test output that says something failed, for runs whose exit code is missing or belongs to a pipe. */
export function outputShowsFailure(output: string): boolean {
  return (
    /\b[1-9]\d* (failed|failing|failures?|errors?)\b/i.test(output) ||
    /^(FAIL|FAILED|--- FAIL)\b/m.test(output) ||
    /\btest result: FAILED\b/.test(output)
  );
}
