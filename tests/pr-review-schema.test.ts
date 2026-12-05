import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { fixtureRoot, runFixture, type FixtureResponse } from "./cli-fixture.ts";

const root = fixtureRoot("ggh-pr-review-schema-");
afterAll(() => rmSync(root, { recursive: true, force: true }));

const head = "a".repeat(40);
const threadId = "PRRT_kwDOFixture";
const prUrl = "https://github.com/fixture/repo/pull/42";
const replyUrl = `${prUrl}#discussion_r123`;
const reviewUrl = `${prUrl}#pullrequestreview-5`;

type JsonSchema = {
  type?: string | string[];
  const?: unknown;
  enum?: unknown[];
  minimum?: number;
  required?: string[];
  properties?: Record<string, JsonSchema>;
  additionalProperties?: boolean;
  items?: JsonSchema;
  anyOf?: JsonSchema[];
};

function matchesSchema(value: unknown, schema: JsonSchema): boolean {
  if (schema.anyOf) return schema.anyOf.some((branch) => matchesSchema(value, branch));
  if (schema.const !== undefined) return value === schema.const;
  if (schema.enum) return schema.enum.includes(value);
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const ok = types.some((kind) => {
      if (kind === "null") return value === null;
      if (kind === "array") return Array.isArray(value);
      if (kind === "integer") return typeof value === "number" && Number.isInteger(value);
      if (kind === "object") return typeof value === "object" && value !== null && !Array.isArray(value);
      return typeof value === kind;
    });
    if (!ok) return false;
  }
  if (schema.minimum !== undefined && (typeof value !== "number" || value < schema.minimum)) return false;
  if (Array.isArray(value)) {
    const itemSchema = schema.items;
    return itemSchema ? value.every((item) => matchesSchema(item, itemSchema)) : true;
  }
  if (typeof value === "object" && value !== null) {
    const record = Object.fromEntries(Object.entries(value));
    for (const key of schema.required ?? []) {
      if (!(key in record)) return false;
    }
    const properties = schema.properties ?? {};
    for (const [key, entry] of Object.entries(record)) {
      const child = properties[key];
      if (!child) {
        if (schema.additionalProperties === false) return false;
        continue;
      }
      if (!matchesSchema(entry, child)) return false;
    }
  }
  return true;
}

const ENVELOPE_METADATA = ["contract", "version", "command", "effects", "operationId", "resources", "error"];

function assertNoEnvelopeRequired(schema: JsonSchema): void {
  for (const field of schema.required ?? []) {
    expect(ENVELOPE_METADATA).not.toContain(field);
  }
  for (const branch of schema.anyOf ?? []) assertNoEnvelopeRequired(branch);
}

describe("PR review loop agent schemas", () => {
  test("discovers scoped schemas for pr threads, its mutations, and pr review without envelope requirements", async () => {
    const threads = JSON.parse((await runFixture(["agent", "schema", "pr", "threads", "--agent"], { root })).stdout);
    expect(threads.status).toBe("succeeded");
    expect(Object.keys(threads.result.resultSchemas).sort()).toEqual([
      "reviewThreadReply", "reviewThreadResolution", "reviewThreads",
    ]);
    expect(threads.result.resultSchemas.reviewThreads).toMatchObject({
      commandPaths: [["pr", "threads"]],
      schema: { required: expect.arrayContaining(["schemaVersion", "threads", "pagination"]) },
    });

    const reply = JSON.parse((await runFixture(["agent", "schema", "pr", "threads", "reply", "--agent"], { root })).stdout);
    expect(Object.keys(reply.result.resultSchemas)).toEqual(["reviewThreadReply"]);
    assertNoEnvelopeRequired(reply.result.resultSchemas.reviewThreadReply.schema);

    for (const action of ["resolve", "unresolve"] as const) {
      const res = JSON.parse((await runFixture(["agent", "schema", "pr", "threads", action, "--agent"], { root })).stdout);
      expect(Object.keys(res.result.resultSchemas)).toEqual(["reviewThreadResolution"]);
      assertNoEnvelopeRequired(res.result.resultSchemas.reviewThreadResolution.schema);
    }

    const review = JSON.parse((await runFixture(["agent", "schema", "pr", "review", "--agent"], { root })).stdout);
    expect(Object.keys(review.result.resultSchemas)).toEqual(["prReview"]);
    assertNoEnvelopeRequired(review.result.resultSchemas.prReview.schema);
  });

  test("validates offline pr threads reply, resolve, and unresolve outputs against their published schemas", async () => {
    const catalog = JSON.parse((await runFixture(["agent", "schema"], { root })).stdout);
    const replySchema: JsonSchema = catalog.coreResultSchemas.reviewThreadReply.schema;
    const resolutionSchema: JsonSchema = catalog.coreResultSchemas.reviewThreadResolution.schema;

    const permissions = (isResolved = false): FixtureResponse => ({
      prefix: ["api", "graphql", "-f"],
      stdout: JSON.stringify({ data: { node: {
        id: threadId, repository: { nameWithOwner: "fixture/repo" },
        isResolved, viewerCanReply: true, viewerCanResolve: !isResolved, viewerCanUnresolve: isResolved,
      } } }),
    });
    const mutation = (output: unknown): FixtureResponse => ({
      prefix: ["api", "graphql", "--hostname", "github.com", "--input", "-"], stdout: JSON.stringify(output),
    });

    for (const args of [
      ["pr", "threads", "reply", threadId, "--body", "Fixed.", "-R", "fixture/repo", "--dry-run", "--agent"],
      ["pr", "threads", "reply", threadId, "--body", "Fixed.", "--dry-run", "--agent"],
    ]) {
      const preview = await runFixture(args, { root });
      expect(preview.exitCode, preview.stderr).toBe(0);
      const doc = JSON.parse(preview.stdout);
      expect(doc.status).toBe("planned");
      expect(matchesSchema(doc.result, replySchema)).toBe(true);
    }

    const appliedReply = await runFixture(["pr", "threads", "reply", threadId, "--body", "Fixed.", "-R", "fixture/repo", "--yes", "--agent"], {
      root,
      responses: [permissions(), mutation({ data: { addPullRequestReviewThreadReply: { comment: { id: "PRRC_1", url: replyUrl } } } })],
    });
    expect(appliedReply.exitCode, appliedReply.stderr).toBe(0);
    const replyDoc = JSON.parse(appliedReply.stdout);
    expect(matchesSchema(replyDoc.result, replySchema)).toBe(true);
    expect(matchesSchema({ action: "reply", threadId }, replySchema)).toBe(false);

    for (const [action, op, isResolved] of [
      ["resolve", "resolveReviewThread", true],
      ["unresolve", "unresolveReviewThread", false],
    ] as const) {
      const preview = await runFixture(["pr", "threads", action, threadId, "-R", "fixture/repo", "--dry-run", "--agent"], { root });
      expect(preview.exitCode, preview.stderr).toBe(0);
      expect(matchesSchema(JSON.parse(preview.stdout).result, resolutionSchema)).toBe(true);

      const applied = await runFixture(["pr", "threads", action, threadId, "-R", "fixture/repo", "--yes", "--agent"], {
        root,
        responses: [permissions(!isResolved), mutation({ data: { [op]: { thread: { id: threadId, isResolved } } } })],
      });
      expect(applied.exitCode, applied.stderr).toBe(0);
      const doc = JSON.parse(applied.stdout);
      expect(matchesSchema(doc.result, resolutionSchema)).toBe(true);
      expect(matchesSchema({ action, threadId, isResolved: "yes" }, resolutionSchema)).toBe(false);
    }
  });

  test("validates offline pr review manual and AI results against the published prReview schema", async () => {
    const catalog = JSON.parse((await runFixture(["agent", "schema"], { root })).stdout);
    const reviewSchema: JsonSchema = catalog.coreResultSchemas.prReview.schema;

    const view: FixtureResponse = {
      prefix: ["pr", "view", "42"],
      stdout: JSON.stringify({ number: 42, title: "Example", headRefOid: head, url: prUrl }),
    };
    const diff: FixtureResponse = {
      prefix: ["pr", "diff", "42"],
      stdout: "diff --git a/example b/example\n--- /dev/null\n+++ b/example\n@@ -0,0 +1 @@\n+example\n",
    };
    const post: FixtureResponse = {
      prefix: ["api", "--method", "POST", "repos/fixture/repo/pulls/42/reviews", "--input", "-"],
      stdout: JSON.stringify({ id: 5, state: "APPROVED", commit_id: head, html_url: reviewUrl }),
    };

    for (const args of [
      ["pr", "review", "42", "--approve", "--body", "Verified.", "--match-head-commit", head, "-R", "fixture/repo", "--dry-run", "--agent"],
      ["pr", "review", "42", "--comment", "--body", "Looks fine.", "--dry-run", "--agent"],
    ]) {
      const preview = await runFixture(args, { root });
      expect(preview.exitCode, preview.stderr).toBe(0);
      const doc = JSON.parse(preview.stdout);
      expect(doc.status).toBe("planned");
      expect(matchesSchema(doc.result, reviewSchema)).toBe(true);
    }

    const applied = await runFixture(["pr", "review", "42", "--approve", "--body", "Verified.", "--match-head-commit", head, "-R", "fixture/repo", "--yes", "--agent"], {
      root, responses: [view, post],
    });
    expect(applied.exitCode, applied.stderr).toBe(0);
    const appliedDoc = JSON.parse(applied.stdout);
    expect(matchesSchema(appliedDoc.result, reviewSchema)).toBe(true);
    expect(matchesSchema({ number: 42, event: "APPROVE", headSha: head, reviewId: 0, url: reviewUrl }, reviewSchema)).toBe(false);

    const aiPreview = await runFixture(["pr", "review", "42", "-R", "fixture/repo", "--dry-run", "--agent"], { root });
    expect(aiPreview.exitCode, aiPreview.stderr).toBe(0);
    expect(JSON.parse(aiPreview.stdout)).toMatchObject({ status: "planned" });
    expect(JSON.parse(aiPreview.stdout).result).toBeUndefined();

    const aiPayload = JSON.stringify({
      summary: "One anchored finding and one unanchored note.",
      findings: [
        { path: "example", line: 1, severity: "concern", body: "Check edge case.", suggestedFix: "@@ -1 +1 @@\n-example\n+checked" },
        { path: "example", line: 99, severity: "nit", body: "Outside diff." },
      ],
    });
    const aiCommand = ["pr", "review", "42", "--local", "-R", "fixture/repo", "--json"];
    const aiReview = await runFixture(aiCommand, {
      root,
      responses: [view, diff],
      config: { hosted_ai_consent: true },
      invoke: `
        process.env.GGH_NO_RECORDS = '1';
        const { CodexProvider } = await import(${JSON.stringify(new URL("../src/services/ai/codex.ts", import.meta.url).href)});
        CodexProvider.prototype.isAvailable = async () => true;
        CodexProvider.prototype.invoke = async () => ${JSON.stringify(aiPayload)};
        const { runCli } = await import(${JSON.stringify(new URL("../src/index.ts", import.meta.url).href)});
        await runCli(['bun', 'ggh', ...${JSON.stringify(aiCommand)}]);
      `,
    });
    expect(aiReview.exitCode, aiReview.stderr).toBe(0);
    const aiDoc = JSON.parse(aiReview.stdout);
    expect(aiDoc.findings).toHaveLength(1);
    expect(aiDoc.unanchored).toHaveLength(1);
    expect(aiDoc.operationId).toBeUndefined();
    expect(matchesSchema(aiDoc, reviewSchema)).toBe(true);
    expect(matchesSchema({ ...aiDoc, findings: [{ path: "example", line: 0, severity: "concern", body: "bad" }] }, reviewSchema)).toBe(false);
  });
});
