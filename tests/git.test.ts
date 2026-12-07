import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execa } from "execa";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  commit,
  deleteLocalBranch,
  findPrTemplate,
  getBranchMergeBase,
  getCurrentBranch,
  getStatus,
  renameBranch,
  setBranchMergeBase,
  squashCommits,
  stageFiles,
  stashDiff,
  stashDrop,
  stashList,
  stashPop,
  stashPush,
  undoCommit,
  worktreeAdd,
  worktreeList,
  worktreeRemove,
} from "../src/services/git.ts";

describe("git service", () => {
  let tempRepo: string;

  beforeEach(async () => {
    tempRepo = realpathSync(mkdtempSync(join(tmpdir(), "good-gh-test-")));
    await execa("git", ["init", "-b", "main"], { cwd: tempRepo });
    await execa("git", ["config", "user.name", "Test User"], { cwd: tempRepo });
    await execa("git", ["config", "user.email", "test@example.com"], { cwd: tempRepo });

    writeFileSync(join(tempRepo, "README.md"), "# Initial Commit\n");
    await execa("git", ["add", "README.md"], { cwd: tempRepo });
    await execa("git", ["commit", "-m", "initial commit"], { cwd: tempRepo });
  });

  afterEach(() => {
    try {
      rmSync(tempRepo, { recursive: true, force: true });
    } catch {
      // Ignore
    }
  });

  it("handles files with spaces and unicode without escaping errors", async () => {
    writeFileSync(join(tempRepo, "file with spaces.txt"), "spaces");
    writeFileSync(join(tempRepo, "café.txt"), "unicode");

    let status = await getStatus(tempRepo);
    expect(status.hasChanges).toBe(true);

    const spaceFile = status.untracked.find((f) => f.path === "file with spaces.txt");
    const unicodeFile = status.untracked.find((f) => f.path === "café.txt");
    expect(spaceFile).toBeDefined();
    expect(unicodeFile).toBeDefined();

    // Staging both files must succeed without quote errors
    await stageFiles(["file with spaces.txt", "café.txt"], tempRepo);
    status = await getStatus(tempRepo);
    expect(status.staged.some((f) => f.path === "file with spaces.txt")).toBe(true);
    expect(status.staged.some((f) => f.path === "café.txt")).toBe(true);

    await commit("feat: add spaces and unicode", undefined, tempRepo);
    status = await getStatus(tempRepo);
    expect(status.staged.length).toBe(0);
  });

  it("creates, lists, and removes git worktrees with new and existing branches", async () => {
    // 1. Create worktree for a NEW branch
    const wtPath = join(tempRepo, ".worktrees", "feat-test");
    await worktreeAdd("feat-test", wtPath, "main", tempRepo);

    let list = await worktreeList(tempRepo);
    expect(list.some((w) => w.branch === "feat-test")).toBe(true);

    await worktreeRemove(wtPath, true, tempRepo);
    list = await worktreeList(tempRepo);
    expect(list.some((w) => w.branch === "feat-test")).toBe(false);

    // 2. Create worktree for an EXISTING branch (must not fail with -b collision)
    const wtPathExisting = join(tempRepo, ".worktrees", "feat-existing");
    await execa("git", ["branch", "tracked-parent"], { cwd: tempRepo });
    await setBranchMergeBase("feat-test", "tracked-parent", tempRepo);
    await worktreeAdd("feat-test", wtPathExisting, "main", tempRepo);
    expect(await getBranchMergeBase("feat-test", tempRepo)).toBe("tracked-parent");
    list = await worktreeList(tempRepo);
    expect(list.some((w) => w.branch === "feat-test")).toBe(true);

    await worktreeRemove(wtPathExisting, true, tempRepo);
  });

  it("refuses to delete an existing directory when creating a worktree", async () => {
    const { mkdirSync, readFileSync } = await import("node:fs");
    const orphanPath = join(tempRepo, ".worktrees", "feat-orphan");
    mkdirSync(orphanPath, { recursive: true });
    writeFileSync(join(orphanPath, "abandoned.txt"), "leftover");

    await expect(worktreeAdd("feat-orphan", orphanPath, "main", tempRepo)).rejects.toThrow(
      "Refusing to replace existing directory",
    );
    expect(readFileSync(join(orphanPath, "abandoned.txt"), "utf-8")).toBe("leftover");
  });

  it("supports undoCommit to reset HEAD~1 while preserving staged changes", async () => {
    writeFileSync(join(tempRepo, "undo-me.txt"), "temporary");
    await stageFiles(["undo-me.txt"], tempRepo);
    await commit("feat: temporary commit", undefined, tempRepo);

    let status = await getStatus(tempRepo);
    expect(status.hasChanges).toBe(false);

    await undoCommit(tempRepo);
    status = await getStatus(tempRepo);
    expect(status.hasChanges).toBe(true);
    expect(status.staged.some((f) => f.path === "undo-me.txt")).toBe(true);
  });

  it("detects merge conflicts accurately in getStatus", async () => {
    const conflictRepo = realpathSync(mkdtempSync(join(tmpdir(), "good-gh-conflict-")));
    try {
      await execa("git", ["init", "-b", "main"], { cwd: conflictRepo });
      await execa("git", ["config", "user.name", "Test User"], { cwd: conflictRepo });
      await execa("git", ["config", "user.email", "test@example.com"], { cwd: conflictRepo });

      writeFileSync(join(conflictRepo, "conflict.txt"), "base\n");
      await execa("git", ["add", "."], { cwd: conflictRepo });
      await execa("git", ["commit", "-m", "base"], { cwd: conflictRepo });

      await execa("git", ["checkout", "-b", "b1"], { cwd: conflictRepo });
      writeFileSync(join(conflictRepo, "conflict.txt"), "branch1\n");
      await execa("git", ["commit", "-am", "b1 change"], { cwd: conflictRepo });

      await execa("git", ["checkout", "main"], { cwd: conflictRepo });
      writeFileSync(join(conflictRepo, "conflict.txt"), "main\n");
      await execa("git", ["commit", "-am", "main change"], { cwd: conflictRepo });

      try {
        await execa("git", ["merge", "b1"], { cwd: conflictRepo });
      } catch {
        // Expected merge conflict
      }

      const status = await getStatus(conflictRepo);
      expect(status.conflicts.length).toBeGreaterThan(0);
      expect(status.conflicts.some((c) => c.path === "conflict.txt")).toBe(true);
    } finally {
      rmSync(conflictRepo, { recursive: true, force: true });
    }
  });

  it("finds PR templates in repository", async () => {
    const { mkdirSync } = await import("node:fs");
    const githubDir = join(tempRepo, ".github");
    mkdirSync(githubDir, { recursive: true });
    writeFileSync(join(githubDir, "pull_request_template.md"), "## PR Template\n");

    const template = await findPrTemplate(tempRepo);
    expect(template).toContain("## PR Template");

    rmSync(join(githubDir, "pull_request_template.md"), { force: true });
  });

  it("manages git stash lifecycle (push, list, diff, pop, drop)", async () => {
    // Clear any previous dirty state
    await execa("git", ["reset", "--hard", "HEAD"], { cwd: tempRepo });
    await execa("git", ["clean", "-fd"], { cwd: tempRepo });

    writeFileSync(join(tempRepo, "stash-me.txt"), "stash content\n");
    await stashPush("test stash message", tempRepo);

    const list = await stashList(tempRepo);
    expect(list.length).toBeGreaterThan(0);
    expect(list.at(0)?.message).toContain("test stash message");

    const diff = await stashDiff("stash@{0}", tempRepo);
    expect(diff).toContain("stash-me.txt");

    await stashPop(undefined, tempRepo);
    let afterPopList = await stashList(tempRepo);
    expect(afterPopList.length).toBe(0);

    // Test stash drop
    await stashPush("drop me", tempRepo);
    afterPopList = await stashList(tempRepo);
    expect(afterPopList.length).toBe(1);
    await stashDrop("stash@{0}", tempRepo);
    afterPopList = await stashList(tempRepo);
    expect(afterPopList.length).toBe(0);

    // Clean up
    rmSync(join(tempRepo, "stash-me.txt"), { force: true });
    await execa("git", ["reset", "--hard", "HEAD"], { cwd: tempRepo });
  });

  it("supports signed commits with signoff flag", async () => {
    writeFileSync(join(tempRepo, "signoff.txt"), "sign me");
    await stageFiles(["signoff.txt"], tempRepo);
    await commit("test: signoff commit", "commit body", { signoff: true, cwd: tempRepo });
    const { stdout } = await execa("git", ["log", "-n", "1"], { cwd: tempRepo });
    expect(stdout).toContain("Signed-off-by:");
    rmSync(join(tempRepo, "signoff.txt"), { force: true });
  });

  it("squashes commits with squashCommits helper", async () => {
    writeFileSync(join(tempRepo, "sq1.txt"), "1");
    await stageFiles(["sq1.txt"], tempRepo);
    await commit("commit 1", "", { cwd: tempRepo });

    writeFileSync(join(tempRepo, "sq2.txt"), "2");
    await stageFiles(["sq2.txt"], tempRepo);
    await commit("commit 2", "", { cwd: tempRepo });

    const result = await squashCommits(2, tempRepo);
    expect(result.previousMessages.length).toBe(2);
    expect(result.previousMessages[0]).toBe("commit 2");
    expect(result.previousMessages[1]).toBe("commit 1");

    // Commit consolidated
    await commit("squashed 1 and 2", "", { cwd: tempRepo });
    rmSync(join(tempRepo, "sq1.txt"), { force: true });
    rmSync(join(tempRepo, "sq2.txt"), { force: true });
  });

  it("renames branch and preserves merge base", async () => {
    await execa("git", ["checkout", "-b", "feat/orig-name"], { cwd: tempRepo });
    await setBranchMergeBase("feat/orig-name", "main", tempRepo);

    await renameBranch("feat/orig-name", "feat/renamed-name", tempRepo);
    const current = await getCurrentBranch(tempRepo);
    expect(current).toBe("feat/renamed-name");

    const preservedBase = await getBranchMergeBase("feat/renamed-name", tempRepo);
    expect(preservedBase).toBe("main");

    // Switch back to main
    await execa("git", ["checkout", "main"], { cwd: tempRepo });
    await deleteLocalBranch("feat/renamed-name", true, tempRepo);
  });
});
