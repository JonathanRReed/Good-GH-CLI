import { describe, expect, it } from "bun:test";
import { buildCommitPrompt, parseJsonResponse } from "../src/services/ai/prompt.ts";

describe("prompt builder", () => {
  it("builds conventional commit prompt matching T3 Code guidelines", () => {
    const prompt = buildCommitPrompt({
      branch: "feat/login",
      stagedFiles: [{ path: "src/auth.ts", status: "modified", staged: true }],
      stagedDiff: "diff --git a/src/auth.ts...",
      style: "conventional",
    });

    expect(prompt).toContain("Conventional Commits");
    expect(prompt).toContain("Branch: feat/login");
    expect(prompt).toContain("- src/auth.ts (modified)");
  });

  it("builds commit prompt with issue linking and diffStat", () => {
    const prompt = buildCommitPrompt({
      branch: "feat/issue-test",
      stagedFiles: [{ path: "src/api.ts", status: "modified", staged: true }],
      stagedDiff: "+new code",
      diffStat: "src/api.ts | 2 +-",
      issue: "99",
      style: "conventional",
    });

    expect(prompt).toContain("Fixes #99");
    expect(prompt).toContain("Diff stat:");
    expect(prompt).toContain("src/api.ts | 2 +-");
  });

  it("parses markdown-fenced JSON response with trailing commas", () => {
    const raw = '```json\n{\n  "subject": "fix: resolve bug",\n  "body": "details",\n}\n```';
    const parsed = parseJsonResponse(raw, { subject: "fallback", body: "" });
    expect(parsed.subject).toBe("fix: resolve bug");
    expect(parsed.body).toBe("details");
  });

  it("extracts balanced JSON surrounded by conversational text with extraneous brackets", () => {
    const raw = `Here is your commit:
{
  "subject": "refactor: extract helper",
  "body": "- cleaner code"
}
Hope this was helpful! Remember to review {file} before pushing.`;
    const parsed = parseJsonResponse(raw, { subject: "fallback", body: "" });
    expect(parsed.subject).toBe("refactor: extract helper");
    expect(parsed.body).toBe("- cleaner code");
  });

  it("returns fallback on malformed JSON", () => {
    const raw = "not a json string at all";
    const parsed = parseJsonResponse(raw, { subject: "fallback", body: "none" });
    expect(parsed.subject).toBe("fallback");
    expect(parsed.body).toBe("none");
  });
});
