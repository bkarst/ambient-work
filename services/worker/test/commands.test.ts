import { describe, expect, it } from "vitest";
import { analyzeCommand, outputShowsFailure, outputShowsPass } from "../src/commands";

describe("analyzeCommand", () => {
  it.each([
    ["pytest -q", false],
    ["python -m pytest", false],
    ["cd api && pytest -q", false],
    ["CI=1 pytest -x", false],
    ["uv run pytest", false],
    ["npm test", false],
    ["pnpm run test:unit", false],
    ["go test ./...", false],
    ["cargo test", false],
    ["cargo test -- --nocapture", false],
    ["make test", false],
    ["python3 -m unittest -q", false],
    ["cd /tmp/proj && python3 -m unittest -q", false],
    ["python -m unittest discover -s tests -p 'test_*.py'", false],
    ["python3 -m unittest tests.test_calc", true],
    ["python3 -m unittest -k add", true],
    ["pytest tests/test_login.py -q", true],
    ["pytest -k login", true],
    ["pytest tests/test_a.py::test_one", true],
    ["npm test -- src/a.test.ts", true],
    ["pnpm vitest run src/a.test.tsx", true],
    ["npx jest -t 'logs in'", true],
    ["go test ./auth -run TestLogin", true],
    ["cargo test login_flow", true],
  ])("%s is a test run (partial=%s)", (command, partial) => {
    const facts = analyzeCommand(command);
    expect(facts.test).not.toBeNull();
    expect(facts.test!.partial).toBe(partial);
    expect(facts.readOnly).toBe(false);
  });

  it("lets a full run outrank a partial one in the same line", () => {
    expect(analyzeCommand("pytest tests/test_a.py && pytest").test).toEqual({ partial: false, runner: "pytest" });
  });

  it.each(["ls -la", "git status", "git log --oneline | head", "rg -n foo src", "cat a.txt && git diff", "gh pr view 12"])(
    "%s is read-only",
    (command) => {
      const facts = analyzeCommand(command);
      expect(facts.readOnly).toBe(true);
      expect(facts.test).toBeNull();
    },
  );

  it("does not mistake mentions of a runner for a run", () => {
    expect(analyzeCommand("echo 'run pytest later'").test).toBeNull();
    expect(analyzeCommand("pip install pytest").test).toBeNull();
    expect(analyzeCommand("git commit -m 'make test pass; pytest'").test).toBeNull();
  });

  it("recognizes git and gh steps", () => {
    expect(analyzeCommand('git add -A && git commit -m "x"')).toMatchObject({ commit: true, push: false, readOnly: false });
    expect(analyzeCommand("git push -u origin feat")).toMatchObject({ push: true });
    expect(analyzeCommand("git -C repo push")).toMatchObject({ push: true });
    expect(analyzeCommand("gh pr create --fill")).toMatchObject({ prCreate: true });
    expect(analyzeCommand("gh pr merge 4 --squash")).toMatchObject({ prMerge: true });
    expect(analyzeCommand("git checkout -b pay-142-rate-limit").branch).toBe("pay-142-rate-limit");
    expect(analyzeCommand("git switch -c fix/login").branch).toBe("fix/login");
    expect(analyzeCommand("git checkout main").branch).toBeNull();
  });

  it("reads a commit or PR whose message comes from a heredoc, as Claude Code 2.1.292 writes them", () => {
    expect(analyzeCommand(`git add calc.py && git commit -m "$(cat <<'EOF'\nFix add function to use addition instead of subtraction\nEOF\n)"`)).toMatchObject({ commit: true, readOnly: false });
    expect(analyzeCommand(`git commit -m "$(cat <<'EOF'\nAdd subtract\n\nCo-Authored-By: Claude <noreply@anthropic.com>\nEOF\n)" && git push -u origin fix-add`)).toMatchObject({ commit: true, push: true });
    expect(analyzeCommand(`gh pr create --title "Fix add" --body "$(cat <<'EOF'\n## Summary\n- git push it\nEOF\n)"`)).toMatchObject({ prCreate: true, push: false });
  });

  it("finds files written from the shell, ignoring heredoc bodies and scratch output", () => {
    const facts = analyzeCommand("cat > calc.py <<'EOF'\ndef add(a, b):\n    return a + b  # git commit; pytest\nEOF\npython3 -m unittest -q 2>&1 | tee /tmp/run.log");
    expect(facts).toMatchObject({ writes: ["calc.py"], commit: false, readOnly: false, test: { partial: false, runner: "unittest" } });
    expect(analyzeCommand("echo 'a > b' && ls > /dev/null").writes).toEqual([]);
    expect(analyzeCommand("printf x >> notes.md && sed -i '' 's/a/b/' src/app.ts").writes).toEqual(["notes.md", "src/app.ts"]);
    expect(analyzeCommand("git diff | tee review.patch").writes).toEqual(["review.patch"]);
    expect(analyzeCommand("pytest -q 2>&1").writes).toEqual([]);
  });

  it("flags piped runs so the exit code is not trusted alone", () => {
    expect(analyzeCommand("pytest 2>&1 | tail -5")).toMatchObject({ piped: true, test: { partial: false } });
  });

  it("uses team-configured test and deploy patterns, and survives a bad one", () => {
    const rules = { testCommands: ["^\\./ci/run-tests\\.sh", "("], deployCommands: ["^(\\./)?scripts/deploy\\.sh prod"] };
    expect(analyzeCommand("./ci/run-tests.sh", rules).test).toEqual({ partial: false, runner: "custom" });
    expect(analyzeCommand("./scripts/deploy.sh production", rules).deploy).toBe(true);
    expect(analyzeCommand("./scripts/deploy.sh staging", rules).deploy).toBe(false);
  });
});

describe("outputShowsPass", () => {
  it("needs the output to say the run passed", () => {
    expect(outputShowsPass("Ran 2 tests in 0.000s\n\nOK")).toBe(true);
    expect(outputShowsPass("212 passed in 18.20s")).toBe(true);
    expect(outputShowsPass("ok  \tgithub.com/acme/auth\t0.31s")).toBe(true);
    expect(outputShowsPass("collected 0 items")).toBe(false);
    expect(outputShowsPass("")).toBe(false);
  });
});

describe("outputShowsFailure", () => {
  it("spots failures in runner output", () => {
    expect(outputShowsFailure("1 failed, 3 passed in 1.02s")).toBe(true);
    expect(outputShowsFailure("--- FAIL: TestLogin (0.00s)")).toBe(true);
    expect(outputShowsFailure("212 passed in 18.20s")).toBe(false);
    expect(outputShowsFailure("0 failed, 12 passed")).toBe(false);
  });
});
