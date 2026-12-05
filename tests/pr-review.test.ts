import { afterAll, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureRoot, runFixture, type FixtureResponse } from "./cli-fixture.ts";

const root = fixtureRoot("ggh-pr-review-");
afterAll(() => rmSync(root, { recursive: true, force: true }));
const head = "a".repeat(40);
const body = "Addressed the comments.\n\nVerified locally.\n";
const url = "https://github.com/fixture/repo/pull/42";
const view: FixtureResponse = { prefix: ["pr", "view", "42"], stdout: JSON.stringify({ number: 42, title: "Example", headRefOid: head, url }) };
const diff: FixtureResponse = { prefix: ["pr", "diff", "42"], stdout: "diff --git a/example b/example\n--- a/example\n+++ b/example\n@@ -0,0 +1 @@\n+example\n" };
const post = (state: string): FixtureResponse => ({
  prefix: ["api", "--method", "POST", "repos/fixture/repo/pulls/42/reviews", "--input", "-"],
  stdout: JSON.stringify({ id: 5, state, commit_id: head, html_url: `${url}#pullrequestreview-5` }),
});
const review = (args: string[], responses: FixtureResponse[] = []) => {
  const command = ["pr", "review", "42", ...args, "-R", "fixture/repo"];
  return runFixture(command, { root, responses, config: { hosted_ai_consent: true }, invoke: `
    const which = Bun.which.bind(Bun);
    Bun.which = (command, options) => command === 'codex' ? 'codex' : which(command, options);
    const { runCli } = await import(${JSON.stringify(new URL("../src/index.ts", import.meta.url).href)});
    await runCli(['bun', 'ggh', ...${JSON.stringify(command)}]);
  ` });
};

describe("pr review", () => {
  test("previews even an AI review with --fix without reading GitHub or starting a provider", async () => {
    const result = await review(["--approve", "--fix", "--yes", "--dry-run", "--agent"], [view, diff]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.calls).toEqual([]);
    expect(result.providerCalls).toEqual([]);
    expect(JSON.parse(result.stdout).status).toBe("planned");
  });

  test("refuses an AI review preview when AI is disabled", async () => {
    const result = await review(["--no-ai", "--dry-run", "--agent"], [view, diff]);
    expect(result.exitCode).toBe(1);
    expect(result.calls).toEqual([]);
    expect(result.providerCalls).toEqual([]);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "failed", error: { code: "invalid_arguments" } });
  });

  test("keeps the AI review path when a verdict flag is used without a body", async () => {
    const result = await review(["--approve", "--local", "--agent"], [view, diff]);
    expect(result.calls).toHaveLength(2);
    expect(result.providerCalls.length).toBeGreaterThan(0);
  });

  test("submits each manual verdict pinned to the current head without invoking AI", async () => {
    const file = join(root, "review.md");
    writeFileSync(file, body);
    for (const [flag, event, state] of [
      ["--approve", "APPROVE", "APPROVED"],
      ["--request-changes", "REQUEST_CHANGES", "CHANGES_REQUESTED"],
      ["--comment", "COMMENT", "COMMENTED"],
    ] as const) {
      const args = flag === "--approve" ? ["--body-file", file, "--match-head-commit", head] : ["--body", body];
      const result = await review([flag, ...args, "--yes", "--agent", "--no-ai"], [view, post(state)]);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.calls).toHaveLength(2);
      expect(result.providerCalls).toEqual([]);
      expect(result.inputs.map(input => JSON.parse(input.text))).toEqual([{ event, body, commit_id: head }]);
      expect(JSON.parse(result.stdout)).toMatchObject({
        result: { number: 42, event, headSha: head, reviewId: 5 }, effects: { completed: ["pr_review_posted:42"] },
      });
    }
  });

  test("refuses a verdict when the PR head differs from --match-head-commit", async () => {
    const result = await review(["--approve", "--body", body, "--match-head-commit", "b".repeat(40), "--yes", "--agent"], [view]);
    expect(result.exitCode).toBe(1);
    expect(result.calls).toHaveLength(1);
    expect(result.providerCalls).toEqual([]);
    expect(JSON.parse(result.stdout)).toMatchObject({ error: { code: "precondition_failed" }, effects: { completed: [], uncertain: [] } });
  });

  test.each([400, 422])("reports HTTP %i rejection without uncertain effects", async (status) => {
    const detail = "Review cannot approve your own pull request";
    const result = await review(["--approve", "--body", body, "--yes", "--agent"], [view, {
      ...post("APPROVED"), exitCode: 1,
      stdout: JSON.stringify({ message: "Validation Failed", errors: [detail] }),
      stderr: `gh: Validation Failed (HTTP ${status})\n`,
    }]);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      error: { code: "precondition_failed", message: expect.stringContaining(detail) }, effects: { completed: [], uncertain: [] },
    });
  });

  test("reports a server failure after sending a verdict as uncertain", async () => {
    const result = await review(["--approve", "--body", body, "--yes", "--agent"], [view, {
      ...post("APPROVED"), exitCode: 1, stdout: "", stderr: "gh: Internal Server Error (HTTP 500)\n",
    }]);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      error: { code: "outcome_uncertain" }, effects: { completed: [], uncertain: ["pr_review_posted:42"] },
    });
  });

  test("previews a manual verdict and requires authorization for the live action", async () => {
    const args = ["--request-changes", "--body", body, "--agent"];
    const preview = await review([...args, "--dry-run"]);
    expect(preview.exitCode, preview.stderr).toBe(0);
    expect(preview.calls).toEqual([]);
    expect(preview.providerCalls).toEqual([]);
    expect(JSON.parse(preview.stdout)).toMatchObject({ status: "planned", result: { number: 42, body, event: "REQUEST_CHANGES" } });
    const unconfirmed = await review(args);
    expect(unconfirmed.exitCode).toBe(1);
    expect(unconfirmed.calls).toEqual([]);
    expect(unconfirmed.providerCalls).toEqual([]);
    expect(JSON.parse(unconfirmed.stdout).status).toBe("needs_input");
  });
});
