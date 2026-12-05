import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { serveMcp, type McpTool } from "../src/services/mcp.ts";
import { fixtureRoot, runFixture, type FixtureResponse } from "./cli-fixture.ts";

const root = fixtureRoot("ggh-mcp-");
const repo = join(root, "repo");
const entry = new URL("../src/index.ts", import.meta.url).href;

beforeAll(() => {
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  };
  git("init", "-q", "-b", "feat/mcp");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "file.txt"), "hello\n");
  git("add", "file.txt");
  git("commit", "-q", "-m", "initial");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

async function runMcpSession(tools: McpTool[], messages: object[]): Promise<Array<Record<string, unknown>>> {
  const input = new PassThrough();
  const chunks: string[] = [];
  const output = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(String(chunk));
      callback();
    },
  });
  const server = serveMcp(tools, "0.7.0-test", input, output);
  for (const message of messages) {
    input.write(`${JSON.stringify(message)}\n`);
  }
  input.end();
  await server;
  return chunks.join("").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

async function runCliMcp(requests: object[], responses: FixtureResponse[] = [], cwd = repo) {
  const result = await runFixture([], {
    root,
    cwd,
    responses,
    invoke: `
      const { Readable } = await import('node:stream');
      const input = Readable.from([${JSON.stringify(requests.map((r) => JSON.stringify(r)).join("\n") + "\n")}]);
      Object.defineProperty(process, 'stdin', { value: input });
      const { runCli } = await import(${JSON.stringify(entry)});
      await runCli(['bun', 'ggh', 'mcp']);
    `,
  });
  expect(result.exitCode, result.stderr).toBe(0);
  const messages = result.stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  return { ...result, messages };
}

describe("MCP protocol transport", () => {
  it("negotiates supported protocolVersion values and falls back to the latest supported", async () => {
    for (const version of ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"]) {
      const replies = await runMcpSession([], [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: version, capabilities: {}, clientInfo: { name: "test", version: "1" } } },
      ]);
      expect((replies[0]?.result as { protocolVersion?: string })?.protocolVersion).toBe(version);
    }

    const unknownReplies = await runMcpSession([], [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2099-01-01", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
    ]);
    expect((unknownReplies[0]?.result as { protocolVersion?: string })?.protocolVersion).toBe("2025-11-25");
  });

  it("ignores results and errors for requests cancelled via notifications/cancelled", async () => {
    let releaseSlow!: () => void;
    let releaseFail!: () => void;
    const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });
    const failGate = new Promise<void>((resolve) => { releaseFail = resolve; });
    const tools: McpTool[] = [
      {
        name: "slow_ok",
        description: "Waits then succeeds",
        annotations: { readOnlyHint: true },
        inputSchema: { type: "object", properties: {} },
        handler: async () => { await slowGate; return { ok: true }; },
      },
      {
        name: "slow_fail",
        description: "Waits then fails",
        annotations: { readOnlyHint: true },
        inputSchema: { type: "object", properties: {} },
        handler: async () => { await failGate; throw new Error("boom"); },
      },
      {
        name: "fast_ok",
        description: "Returns immediately",
        annotations: { readOnlyHint: true },
        inputSchema: { type: "object", properties: {} },
        handler: async () => ({ fast: true }),
      },
    ];

    const input = new PassThrough();
    const chunks: string[] = [];
    const output = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(String(chunk));
        callback();
      },
    });
    const server = serveMcp(tools, "0.7.0-test", input, output);

    const write = (msg: object) => input.write(`${JSON.stringify(msg)}\n`);
    write({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
    write({ jsonrpc: "2.0", method: "notifications/initialized" });
    write({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "slow_ok", arguments: {} } });
    write({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "slow_fail", arguments: {} } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    write({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2, reason: "aborted" } });
    write({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 3, reason: "aborted" } });
    write({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "fast_ok", arguments: {} } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    releaseSlow();
    releaseFail();
    input.end();
    await server;

    const replies = chunks.join("").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { id?: number; result?: unknown });
    expect(replies.map((r) => r.id)).toEqual([1, 4]);
    expect(replies.find((r) => r.id === 4)?.result).toMatchObject({ content: [{ type: "text", text: '{"fast":true}' }] });
  });
});

describe("MCP tool parity", () => {
  const initRequests = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
  ];

  it("advertises readOnlyHint on every tool and exposes agent brief, CI evidence, and inbox", async () => {
    const { messages } = await runCliMcp([
      ...initRequests,
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
    ]);
    const listReply = messages.find((m) => m.id === 2);
    const tools = (listReply?.result as { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> }).tools;
    expect(tools).toHaveLength(14);
    for (const tool of tools) {
      expect(tool.annotations, tool.name).toEqual({ readOnlyHint: true });
    }
    const names = tools.map((t) => t.name);
    expect(names).toContain("ggh_agent_brief");
    expect(names).toContain("ggh_ci_why");
    expect(names).toContain("ggh_inbox");
  });

  it("returns isError: true on tool-level failures instead of error objects as success content", async () => {
    const { messages } = await runCliMcp(
      [
        ...initRequests,
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ggh_pr_view", arguments: {} } },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "ggh_checks", arguments: {} } },
        { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "ggh_ci_why", arguments: {} } },
        { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "ggh_inbox", arguments: {} } },
      ],
      [
        { prefix: ["pr", "view"], exitCode: 1, stderr: 'no pull requests found for branch "feat/mcp"' },
        { prefix: ["pr", "checks"], exitCode: 1, stderr: "dial tcp 127.0.0.1:9: connect: connection refused" },
        { prefix: ["api", "graphql"], exitCode: 1, stderr: "HTTP 502: Bad Gateway" },
      ],
    );
    const prView = messages.find((m) => m.id === 2)?.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(prView.isError).toBe(true);
    expect(prView.content[0]?.text).toContain("No PR found");

    const checks = messages.find((m) => m.id === 3)?.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(checks.isError).toBe(true);
    expect(checks.content[0]?.text).toContain("connection refused");

    const ciWhy = messages.find((m) => m.id === 4)?.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(ciWhy.isError).toBe(true);
    expect(ciWhy.content[0]?.text).toContain("no pull requests found");

    const inboxErr = messages.find((m) => m.id === 5)?.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(inboxErr.isError).toBe(true);
    expect(inboxErr.content[0]?.text).toContain("502");
  });

  it("returns isError: true from ggh_ci_why when the whole Actions read fails", async () => {
    const headSha = "c".repeat(40);
    const { messages } = await runCliMcp(
      [
        ...initRequests,
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ggh_ci_why", arguments: {} } },
      ],
      [
        { prefix: ["pr", "view", "--json", "number,url,headRefOid,statusCheckRollup"], stdout: JSON.stringify({ number: 12, url: "https://github.com/fixture/repo/pull/12", headRefOid: headSha, statusCheckRollup: [] }) },
        { prefix: ["api", `repos/{owner}/{repo}/actions/runs?head_sha=${headSha}&per_page=100&page=1`], exitCode: 1, stderr: "HTTP 403: Resource not accessible by integration" },
      ],
    );
    const ciWhy = messages.find((m) => m.id === 2)?.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(ciWhy.isError).toBe(true);
    expect(ciWhy.content[0]?.text).toContain("HTTP 403");

    const empty = await runCliMcp(
      [
        ...initRequests,
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ggh_ci_why", arguments: {} } },
      ],
      [
        { prefix: ["pr", "view", "--json", "number,url,headRefOid,statusCheckRollup"], stdout: JSON.stringify({ number: 12, url: "https://github.com/fixture/repo/pull/12", headRefOid: headSha, statusCheckRollup: [] }) },
        { prefix: ["api", `repos/{owner}/{repo}/actions/runs?head_sha=${headSha}&per_page=100&page=1`], stdout: '{"workflow_runs":[]}' },
      ],
    );
    const emptyRes = empty.messages.find((m) => m.id === 2)?.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(emptyRes.isError).toBeUndefined();
    expect(JSON.parse(emptyRes.content[0]?.text ?? "{}")).toMatchObject({ runs: [], unavailable: [{ source: "runs", reason: "No runs found for the PR head SHA." }] });
  });

  it("serves ggh_agent_brief, bounded ggh_ci_why, and ggh_inbox", async () => {
    const headSha = "b".repeat(40);
    const bigLog = Array.from({ length: 80 }, (_, i) => `2026-10-22T00:00:00Z src/file${i}.ts:${i + 1}:1: error TS2322: ${"x".repeat(60)}`).join("\n");
    const inboxResponse = {
      data: {
        viewer: { login: "fixture" },
        review: { issueCount: 0, nodes: [] },
        authored: {
          issueCount: 1,
          nodes: [{
            number: 12,
            title: "Ready PR",
            url: "https://github.com/fixture/repo/pull/12",
            isDraft: false,
            updatedAt: "2026-10-28T00:00:00Z",
            headRefName: "feat/mcp",
            baseRefName: "main",
            repository: { nameWithOwner: "fixture/repo", defaultBranchRef: { name: "main" } },
            author: { login: "fixture" },
            reviewDecision: "APPROVED",
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            mergeQueueEntry: null,
            commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
          }],
        },
        rateLimit: { remaining: 4999, resetAt: "2099-01-01T00:00:00Z", cost: 1 },
      },
    };
    const { messages } = await runCliMcp(
      [
        ...initRequests,
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ggh_agent_brief", arguments: { local: true } } },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "ggh_ci_why", arguments: { maxOutputBytes: 1024 } } },
        { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "ggh_inbox", arguments: { limit: 5 } } },
      ],
      [
        { prefix: ["pr", "view", "--json", "number,url,headRefOid,statusCheckRollup"], stdout: JSON.stringify({ number: 12, url: "https://github.com/fixture/repo/pull/12", headRefOid: headSha, statusCheckRollup: [] }) },
        { prefix: ["api", `repos/{owner}/{repo}/actions/runs?head_sha=${headSha}&per_page=100&page=1`], stdout: JSON.stringify({ workflow_runs: [{ id: 500, workflow_id: 1, event: "pull_request", conclusion: "failure" }] }) },
        { prefix: ["run", "view", "500", "--json"], stdout: JSON.stringify({ databaseId: 500, headSha, url: "https://github.com/fixture/repo/actions/runs/500", workflowName: "CI", conclusion: "failure", jobs: [{ databaseId: 600, name: "typecheck", conclusion: "failure", url: "https://github.com/fixture/repo/actions/runs/500/job/600", steps: [{ name: "Run tsc", number: 4, conclusion: "failure" }] }] }) },
        { prefix: ["api", "repos/{owner}/{repo}/actions/jobs/600"], stdout: JSON.stringify({ check_run_url: "https://api.github.com/repos/fixture/repo/check-runs/700" }) },
        { prefix: ["api", "repos/{owner}/{repo}/check-runs/700/annotations"], stdout: "[]" },
        { prefix: ["run", "view", "500", "--job", "600", "--log-failed"], stdout: bigLog },
        { prefix: ["api", "graphql"], stdout: JSON.stringify(inboxResponse) },
      ],
    );

    const briefRes = messages.find((m) => m.id === 2)?.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(briefRes.isError).toBeUndefined();
    expect(JSON.parse(briefRes.content[0]?.text ?? "{}")).toMatchObject({
      schemaVersion: 1,
      checkout: { branch: "feat/mcp" },
      pullRequest: { state: "skipped" },
    });

    const ciRes = messages.find((m) => m.id === 3)?.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(ciRes.isError).toBeUndefined();
    const ciText = ciRes.content[0]?.text ?? "";
    expect(Buffer.byteLength(ciText)).toBeLessThanOrEqual(1024);
    expect(JSON.parse(ciText)).toMatchObject({
      schemaVersion: 1,
      repository: "fixture/repo",
      pr: { number: 12 },
      outputTruncated: { maxBytes: 1024 },
    });

    const inboxRes = messages.find((m) => m.id === 4)?.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(inboxRes.isError).toBeUndefined();
    expect(JSON.parse(inboxRes.content[0]?.text ?? "{}")).toMatchObject({
      schemaVersion: 1,
      sections: { readyToMerge: { state: "available", total: 1 } },
    });
  });
});
