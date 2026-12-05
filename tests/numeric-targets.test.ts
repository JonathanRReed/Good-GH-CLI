import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureRoot, runFixture } from "./cli-fixture.ts";

const root = fixtureRoot("ggh-numeric-targets-");
const repo = join(root, "repo");
const invalidIds = ["42junk", "0", "-1", "1.2"];

beforeAll(async () => {
  const git = async (args: string[]) => {
    const child = Bun.spawn(["git", ...args], { cwd: root, stdout: "ignore", stderr: "pipe" });
    expect(await child.exited).toBe(0);
  };
  await git(["init", "-b", "main", repo]);
  await git(["-C", repo, "config", "user.name", "Fixture"]);
  await git(["-C", repo, "config", "user.email", "fixture@example.com"]);
  writeFileSync(join(repo, "tracked.txt"), "base\n");
  await git(["-C", repo, "add", "."]);
  await git(["-C", repo, "commit", "-m", "base"]);
});

describe("Actions run targets", () => {
  it.each([...invalidIds, "9007199254740992"])("rejects invalid run ID %s before checking auth", async (id) => {
    for (const args of [["run", "--", id], ["run", "rerun", "--yes", "--", id], ["run", "cancel", "--yes", "--", id]]) {
      const result = await runFixture(["--agent", ...args], { root, cwd: repo });
      expect(result.exitCode, args.join(" ")).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({ error: { code: "invalid_arguments" } });
      expect(result.calls, args.join(" ")).toEqual([]);
    }
  });

  it("reads runs in an explicit repository outside a Git checkout", async () => {
    const responses = [
      { prefix: ["run", "view", "42"], stdout: JSON.stringify({ databaseId: 42, conclusion: "success", jobs: [] }) },
      { prefix: ["run", "list"], stdout: "[]" },
    ];
    for (const args of [["run", "42"], ["run"]]) {
      const result = await runFixture([...args, "-R", "fixture/repo", "--json"], { root, responses });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(args.length === 2 ? { run: { databaseId: 42, conclusion: "success" }, jobs: [], log: null, logStatus: "not_applicable" } : []);
      const read = result.calls.find(call => call[0] === "run");
      expect(read?.slice(-2)).toEqual(["--repo", "fixture/repo"]);
      expect(read).not.toContain("--branch");
    }
  });
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("numeric issue and pull request targets", () => {
  it.each(invalidIds)("rejects invalid issue and PR target %s before any GitHub call", async (id) => {
    for (const args of [
      ["issue", id, "--json"],
      ["issue", "close", id, "--yes", "--json"],
      ["pr", id, "--json"],
      ["pr", "close", id, "--yes", "--json"],
    ]) {
      const result = await runFixture(args, { root, cwd: repo });
      expect(result.exitCode, `${args.join(" ")}: ${result.stdout}`).not.toBe(0);
      expect(result.calls, `${args.join(" ")} called gh`).toEqual([]);
    }
  });

  it.each(invalidIds)("rejects invalid lifecycle and review ID %s without looking up the current PR", async (id) => {
    for (const args of [
      ["pr", "view", id, "--json"],
      ["pr", "review", id, "--ai", "--json"],
    ]) {
      const result = await runFixture(args, { root, cwd: repo });
      expect(result.exitCode, `${args.join(" ")}: ${result.stdout}`).not.toBe(0);
      expect(result.calls, `${args.join(" ")} called gh`).toEqual([]);
    }
  });

  it("preserves valid issue and PR number 42", async () => {
    const issue = await runFixture(["issue", "42", "--json"], {
      root,
      cwd: repo,
      responses: [{
        prefix: ["issue", "view", "42", "--json"],
        stdout: JSON.stringify({ number: 42, title: "Fixture issue", state: "OPEN", url: "https://github.com/fixture/repo/issues/42", author: { login: "fixture" } }),
      }],
    });
    expect(issue.exitCode).toBe(0);
    expect(JSON.parse(issue.stdout)).toMatchObject({ number: 42, title: "Fixture issue" });
    expect(issue.calls.some((args) => args[0] === "issue" && args[1] === "view" && args[2] === "42")).toBe(true);

    const closedIssue = await runFixture(["issue", "close", "42", "--yes", "--json"], {
      root,
      cwd: repo,
      responses: [{ prefix: ["issue", "close", "42"] }],
    });
    expect(closedIssue.exitCode).toBe(0);
    expect(JSON.parse(closedIssue.stdout)).toMatchObject({ number: 42, action: "close" });
    expect(closedIssue.calls.some((args) => args[0] === "issue" && args[1] === "close" && args[2] === "42")).toBe(true);

    const pr = await runFixture(["pr", "42", "--web", "--json"], {
      root,
      cwd: repo,
      responses: [{ prefix: ["pr", "view", "--web", "42"] }],
    });
    expect(pr.exitCode).toBe(0);
    expect(JSON.parse(pr.stdout)).toMatchObject({ action: "open", number: 42 });
    expect(pr.calls.some((args) => args[0] === "pr" && args[1] === "view" && args.at(-1) === "42")).toBe(true);
  });
});
