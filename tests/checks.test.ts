import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureRoot, runFixture, type FixtureResponse } from "./cli-fixture.ts";

const root = fixtureRoot("ggh-checks-");
const repo = join(root, "repo");
const outside = join(root, "outside");
const headSha = "a".repeat(40);
const activePr = { number: 7, title: "Fix checks", state: "OPEN", url: "https://github.com/fixture/repo/pull/7", headRefOid: headSha };

beforeAll(() => {
  mkdirSync(outside, { recursive: true });
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  };
  git("init", "-q", "-b", "feat/checks");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "file.txt"), "hello\n");
  git("add", "file.txt");
  git("commit", "-q", "-m", "initial");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

function runChecks(args: string[], responses: FixtureResponse[], cwd = repo) {
  const strictResponses: FixtureResponse[] = [
    { prefix: ["pr", "view", "--json", "number,title,state,url,headRefOid", "--repo"], exitCode: 1, stderr: "argument required when using the --repo flag" },
    { prefix: ["pr", "view", "--repo"], exitCode: 1, stderr: "argument required when using the --repo flag" },
    ...responses,
  ];
  return runFixture(["checks", ...args], { root, cwd, responses: strictResponses });
}

describe("truthful checks and PR diff reads", () => {
  it("classifies connection, forbidden, rate-limit, and missing-PR failures instead of returning empty checks", async () => {
    const offline = await runChecks(["--agent"], [
      { prefix: ["pr", "view"], stdout: JSON.stringify(activePr) },
      { prefix: ["pr", "checks"], exitCode: 1, stderr: 'Get "https://api.github.com/": dial tcp 127.0.0.1:9: connect: connection refused' },
    ]);
    expect(offline.exitCode).toBe(1);
    expect(JSON.parse(offline.stdout)).toMatchObject({ status: "failed", error: { code: "network" }, effects: { uncertain: [] } });

    const prViewOffline = await runChecks(["--agent"], [
      { prefix: ["pr", "view"], exitCode: 1, stderr: 'Get "https://api.github.com/": dial tcp 127.0.0.1:9: connect: connection refused' },
    ]);
    expect(prViewOffline.exitCode).toBe(1);
    expect(JSON.parse(prViewOffline.stdout)).toMatchObject({ status: "failed", error: { code: "network" }, effects: { uncertain: [] } });

    const forbidden = await runChecks(["--agent"], [
      { prefix: ["pr", "view"], stdout: JSON.stringify(activePr) },
      { prefix: ["pr", "checks"], exitCode: 1, stderr: "HTTP 403: Resource not accessible by integration" },
    ]);
    expect(forbidden.exitCode).toBe(1);
    expect(JSON.parse(forbidden.stdout)).toMatchObject({ status: "failed", error: { code: "forbidden" } });

    const limited = await runChecks(["--agent"], [
      { prefix: ["pr", "view"], stdout: JSON.stringify(activePr) },
      { prefix: ["pr", "checks"], exitCode: 1, stderr: "HTTP 429: Too Many Requests\nRetry-After: 45" },
    ]);
    expect(limited.exitCode).toBe(1);
    expect(JSON.parse(limited.stdout)).toMatchObject({ status: "failed", error: { code: "rate_limited", retryAfterSeconds: 45 } });

    const noPr = await runChecks(["--agent"], [
      { prefix: ["pr", "view"], exitCode: 1, stderr: 'no pull requests found for branch "feat/checks"' },
    ]);
    expect(noPr.exitCode).toBe(1);
    expect(JSON.parse(noPr.stdout)).toMatchObject({ status: "failed", error: { code: "not_found" } });
  });

  it("classifies failed PR diff reads instead of returning an empty patch", async () => {
    const forbidden = await runFixture(["pr", "diff", "7", "-R", "fixture/repo", "--agent"], {
      root,
      cwd: outside,
      responses: [{ prefix: ["pr", "diff", "7"], exitCode: 1, stderr: "HTTP 403: Resource not accessible by integration" }],
    });
    expect(forbidden.exitCode).toBe(1);
    expect(JSON.parse(forbidden.stdout)).toMatchObject({ status: "failed", error: { code: "forbidden" }, effects: { uncertain: [] } });

    const offline = await runFixture(["pr", "diff", "7", "-R", "fixture/repo", "--agent"], {
      root,
      cwd: outside,
      responses: [{ prefix: ["pr", "diff", "7"], exitCode: 1, stderr: "dial tcp: lookup api.github.com: no such host" }],
    });
    expect(offline.exitCode).toBe(1);
    expect(JSON.parse(offline.stdout)).toMatchObject({ status: "failed", error: { code: "network" } });
  });

  it("keeps zero checks, pending checks, and passing checks distinct", async () => {
    const noChecksResponses: FixtureResponse[] = [
      { prefix: ["pr", "view"], stdout: JSON.stringify(activePr) },
      { prefix: ["pr", "checks"], exitCode: 1, stderr: "no checks reported on the 'feat/checks' branch" },
      { prefix: ["api", `repos/{owner}/{repo}/actions/runs?head_sha=${headSha}&per_page=100`], stdout: '{"workflow_runs":[]}' },
    ];
    const zeroHuman = await runChecks([], noChecksResponses);
    expect(zeroHuman.exitCode, zeroHuman.stderr).toBe(0);
    expect(zeroHuman.stderr).toContain("No CI");
    expect(zeroHuman.stderr).not.toContain("All CI checks passed");

    const zeroAgent = await runChecks(["--agent"], noChecksResponses);
    expect(zeroAgent.exitCode, zeroAgent.stderr).toBe(0);
    expect(JSON.parse(zeroAgent.stdout)).toMatchObject({ status: "succeeded", result: { checks: [], status: "none" } });

    const pendingResponses: FixtureResponse[] = [
      { prefix: ["pr", "view"], stdout: JSON.stringify(activePr) },
      { prefix: ["pr", "checks"], exitCode: 8, stdout: JSON.stringify([{ name: "test", state: "PENDING", description: "queued" }]) },
    ];
    const pendingHuman = await runChecks([], pendingResponses);
    expect(pendingHuman.exitCode, pendingHuman.stderr).toBe(0);
    expect(pendingHuman.stderr).toContain("still in progress");
    expect(pendingHuman.stderr).not.toContain("All CI checks passed");

    const pendingAgent = await runChecks(["--agent"], pendingResponses);
    expect(pendingAgent.exitCode, pendingAgent.stderr).toBe(0);
    expect(JSON.parse(pendingAgent.stdout)).toMatchObject({ status: "succeeded", result: { status: "pending", checks: [{ name: "test", state: "PENDING" }] } });

    const passHuman = await runChecks([], [
      { prefix: ["pr", "view"], stdout: JSON.stringify(activePr) },
      { prefix: ["pr", "checks"], stdout: JSON.stringify([{ name: "test", state: "SUCCESS", description: "passed" }]) },
    ]);
    expect(passHuman.exitCode, passHuman.stderr).toBe(0);
    expect(passHuman.stderr).toContain("All CI checks passed");
  });

  it("reports queued or awaiting-approval workflow runs as pending when no check-runs exist yet", async () => {
    const responses: FixtureResponse[] = [
      { prefix: ["pr", "view"], stdout: JSON.stringify(activePr) },
      { prefix: ["pr", "checks"], exitCode: 1, stderr: "no checks reported on the 'feat/checks' branch" },
      {
        prefix: ["api", `repos/{owner}/{repo}/actions/runs?head_sha=${headSha}&per_page=100`],
        stdout: JSON.stringify({
          workflow_runs: [
            { id: 101, name: "CI", status: "queued", conclusion: null, html_url: "https://github.com/fixture/repo/actions/runs/101" },
            { id: 102, name: "Fork Checks", status: "action_required", conclusion: "action_required", html_url: "https://github.com/fixture/repo/actions/runs/102" },
          ],
        }),
      },
    ];
    const agent = await runChecks(["--agent"], responses);
    expect(agent.exitCode, agent.stderr).toBe(0);
    expect(JSON.parse(agent.stdout)).toMatchObject({
      status: "succeeded",
      result: {
        status: "pending",
        checks: [
          { name: "CI", state: "PENDING", description: "queued" },
          { name: "Fork Checks", state: "PENDING", description: "awaiting approval" },
        ],
      },
    });

    const human = await runChecks([], responses);
    expect(human.exitCode, human.stderr).toBe(0);
    expect(human.stderr).toContain("still in progress");
    expect(human.stderr).not.toContain("No CI");
  });

  it("fails classified instead of returning status none when the Actions fallback errors", async () => {
    const rateLimited: FixtureResponse[] = [
      { prefix: ["pr", "view"], stdout: JSON.stringify(activePr) },
      { prefix: ["pr", "checks"], exitCode: 1, stderr: "no checks reported on the 'feat/checks' branch" },
      {
        prefix: ["api", `repos/{owner}/{repo}/actions/runs?head_sha=${headSha}&per_page=100`],
        exitCode: 1,
        stderr: "HTTP 429: Too Many Requests\nRetry-After: 30",
      },
    ];
    const agent = await runChecks(["--agent"], rateLimited);
    expect(agent.exitCode).toBe(1);
    expect(JSON.parse(agent.stdout)).toMatchObject({
      status: "failed",
      error: { code: "rate_limited", retryAfterSeconds: 30 },
      effects: { uncertain: [] },
    });

    const human = await runChecks([], rateLimited);
    expect(human.exitCode).toBe(1);
    expect(human.stderr).not.toContain("No CI checks reported");
  });

  it("refuses --watch with --agent instead of returning immediately", async () => {
    const result = await runChecks(["--watch", "--agent"], []);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "failed", error: { code: "invalid_arguments" } });
    expect(result.calls).toEqual([]);
  });

  it("requires a PR number with -R before calling gh and works with -R plus a PR number outside a checkout", async () => {
    const missing = await runChecks(["-R", "fixture/repo", "--agent"], [
      { prefix: ["pr", "view", "7"], stdout: JSON.stringify(activePr) },
      { prefix: ["pr", "checks", "7"], stdout: JSON.stringify([{ name: "build", state: "SUCCESS", description: "ok" }]) },
    ], outside);
    expect(missing.exitCode).toBe(1);
    expect(JSON.parse(missing.stdout)).toMatchObject({
      status: "needs_input",
      error: { code: "missing_input" },
      requiredInputs: [{ name: "pr" }],
      effects: { uncertain: [] },
    });
    expect(missing.calls).toEqual([]);

    const invalid = await runChecks(["abc", "-R", "fixture/repo", "--agent"], [], outside);
    expect(invalid.exitCode).toBe(1);
    expect(JSON.parse(invalid.stdout)).toMatchObject({ status: "failed", error: { code: "invalid_arguments" } });
    expect(invalid.calls).toEqual([]);

    const explicit = await runChecks(["7", "-R", "fixture/repo", "--agent"], [
      { prefix: ["pr", "view", "7"], stdout: JSON.stringify(activePr) },
      { prefix: ["pr", "checks", "7"], stdout: JSON.stringify([{ name: "build", state: "SUCCESS", description: "ok" }]) },
    ], outside);
    expect(explicit.exitCode, explicit.stderr).toBe(0);
    expect(JSON.parse(explicit.stdout)).toMatchObject({
      status: "succeeded",
      result: { pullRequest: { number: 7, headRefOid: headSha }, status: "passed" },
    });
    expect(explicit.calls.some(call => call[0] === "pr" && call[1] === "view" && call[2] === "7" && call.includes("--repo") && call.includes("fixture/repo"))).toBe(true);
    expect(explicit.calls.some(call => call[0] === "pr" && call[1] === "checks" && call[2] === "7" && call.includes("--repo") && call.includes("fixture/repo"))).toBe(true);
  });

  it("publishes the checks result schema and human-only --watch help in agent schema and skill reference", async () => {
    const schemaRun = await runFixture(["agent", "schema", "checks"], { root, cwd: outside });
    expect(schemaRun.exitCode, schemaRun.stderr).toBe(0);
    const schema = JSON.parse(schemaRun.stdout);
    expect(schema.resultSchemas.checks.schema.properties.status.enum).toEqual(["none", "passed", "pending", "failed"]);
    expect(schema.resultSchemas.checks.schema.properties.pullRequest.properties.headRefOid.type).toBe("string");

    const help = await runChecks(["--help"], [], outside);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("--watch");
    expect(help.stdout).toMatch(/--watch.*(?:--json|--agent|human)/i);

    const reference = readFileSync(join(import.meta.dir, "..", "skills", "ggh", "reference.md"), "utf8");
    expect(reference).toContain("| `ggh checks` | `[pr]` |");
    expect(reference).toContain("[checks](#checks)");
  });
});
