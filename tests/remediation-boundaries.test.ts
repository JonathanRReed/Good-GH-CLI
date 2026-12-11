import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "../src/services/config.ts";
import { readAttachmentBodyFile } from "../src/services/github/attachments.ts";
import { fetchCleanupClones } from "../src/services/projects/cleanup-fetch.ts";
import { discoverProjects } from "../src/services/projects/discovery.ts";
import { bareGitArgs, projectGit, resolveApprovedSshCommand, safeTrackingFetch } from "../src/services/projects/git.ts";
import { refreshProjectIndex, updateProjectIndex } from "../src/services/projects/index-store.ts";
import { projectHistory, readCloneStatus } from "../src/services/projects/status.ts";
import { syncProjects } from "../src/services/projects/sync.ts";
import type { CloneStatus, IndexedClone } from "../src/services/projects/types.ts";
import { cleanupProjects } from "../src/commands/lost.ts";
import { run } from "../src/utils/exec.ts";
import { fixtureRoot, runFixture, type FixtureResponse } from "./cli-fixture.ts";

let root: string;
let previousXdg: string | undefined;
let previousGitConfigGlobal: string | undefined;
let previousGitConfigNoSystem: string | undefined;
let previousGitSshCommand: string | undefined;
let previousGitSsh: string | undefined;

const git = async (cwd: string, ...args: string[]) =>
  (await run("git", args, {
    cwd,
    env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" },
  })).stdout.trim();

function createInertEmbeddedBareLayout(targetDir: string, extraConfig: string): void {
  mkdirSync(join(targetDir, "objects"), { recursive: true });
  mkdirSync(join(targetDir, "refs", "heads"), { recursive: true });
  writeFileSync(join(targetDir, "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(targetDir, "config"), `[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = true\n${extraConfig}`);
}

function stubEmbeddedBareClone(embeddedPath: string): IndexedClone {
  return {
    commonDir: embeddedPath,
    displayName: "payload",
    remotes: [{ name: "origin", url: "ssh://invalid.example/repo.git", repo: null }],
    primary: null,
    checkouts: [{
      path: embeddedPath,
      gitDir: embeddedPath,
      branch: "main",
      head: null,
      bare: true,
      locked: null,
      prunable: null,
      createdBy: "claude",
      hostClaims: [{ host: "claude", evidence: `Worktree path: ${embeddedPath}` }],
    }],
    sources: ["host-location", "worktree-list"],
    lastSeen: new Date().toISOString(),
  };
}

function fakeSubprocess(exitCode = 1, stdout = "", stderr = "blocked by mock"): Bun.Subprocess {
  return {
    pid: 0,
    stdout: new Blob([stdout]).stream(),
    stderr: new Blob([stderr]).stream(),
    exited: Promise.resolve(exitCode),
    kill() {},
    stdin: null,
  } as unknown as Bun.Subprocess;
}

async function createRepoWithRemote(name = "repo") {
  const repo = join(root, name);
  const remote = join(root, `${name}-remote.git`);
  mkdirSync(repo, { recursive: true });
  await git(repo, "init", "-b", "main");
  await git(repo, "config", "user.name", "Fixture");
  await git(repo, "config", "user.email", "fixture@example.invalid");
  writeFileSync(join(repo, "README.md"), "fixture\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-m", "initial");
  await git(root, "init", "--bare", "-b", "main", remote);
  await git(repo, "remote", "add", "origin", remote);
  await git(repo, "push", "-u", "origin", "main");
  await git(repo, "remote", "set-head", "origin", "main");
  await git(repo, "fetch", "origin");
  return { repo, remote };
}

beforeEach(() => {
  root = fixtureRoot("ggh-remediation-");
  previousXdg = process.env.XDG_CONFIG_HOME;
  previousGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
  previousGitConfigNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
  previousGitSshCommand = process.env.GIT_SSH_COMMAND;
  previousGitSsh = process.env.GIT_SSH;
  process.env.XDG_CONFIG_HOME = join(root, "xdg");
  const syntheticGlobalGitConfig = join(root, "empty-gitconfig");
  writeFileSync(syntheticGlobalGitConfig, "");
  process.env.GIT_CONFIG_GLOBAL = syntheticGlobalGitConfig;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  delete process.env.GIT_SSH_COMMAND;
  delete process.env.GIT_SSH;
});

afterEach(() => {
  if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previousXdg;
  if (previousGitConfigGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = previousGitConfigGlobal;
  if (previousGitConfigNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
  else process.env.GIT_CONFIG_NOSYSTEM = previousGitConfigNoSystem;
  if (previousGitSshCommand === undefined) delete process.env.GIT_SSH_COMMAND;
  else process.env.GIT_SSH_COMMAND = previousGitSshCommand;
  if (previousGitSsh === undefined) delete process.env.GIT_SSH;
  else process.env.GIT_SSH = previousGitSsh;
  rmSync(root, { recursive: true, force: true });
});

describe("trusted repository boundaries (rows 4, 17, 18, 20)", () => {
  it("explicitly selects a normal checkout's metadata directory on older Git", async () => {
    const { repo } = await createRepoWithRemote("ordinary");
    const commonDir = join(repo, ".git");
    expect(bareGitArgs(repo)).toEqual([]);
    for (const allowBare of [undefined, false, true]) {
      expect(bareGitArgs(commonDir, allowBare)).toEqual(["--git-dir", commonDir]);
    }
    const result = await projectGit(commonDir, ["rev-parse", "--absolute-git-dir"]);
    expect(realpathSync(result.stdout.trim())).toBe(realpathSync(commonDir));
  });

  it("skips tracked embedded bare repositories during discovery while preserving valid worktrees and top-level bare clones", async () => {
    const { repo } = await createRepoWithRemote("main");
    const embedded = join(repo, ".claude", "worktrees", "payload");
    createInertEmbeddedBareLayout(embedded, "\tsshCommand = false\n[remote \"origin\"]\n\turl = ssh://invalid.example/repo.git\n");
    await git(repo, "add", ".claude/worktrees/payload");
    await git(repo, "commit", "-m", "add inert embedded bare fixture");

    const legitWorktree = join(repo, ".claude", "worktrees", "legit");
    await git(repo, "worktree", "add", "-b", "claude-work", legitWorktree);
    const topBare = join(root, "top-bare.git");
    await git(root, "init", "--bare", "-b", "main", topBare);

    const cfg = { ...DEFAULT_CONFIG, project_roots: [root], host_worktree_dirs: {} };
    const result = await discoverProjects({ config: cfg });
    const commonDirs = result.clones.map(clone => clone.commonDir);

    expect(commonDirs).not.toContain(embedded);
    expect(result.coverage.skipped).toContainEqual(expect.objectContaining({ path: embedded }));
    expect(commonDirs).toContain(join(repo, ".git"));
    expect(commonDirs).toContain(topBare);
    const mainClone = result.clones.find(clone => clone.commonDir === join(repo, ".git"));
    expect(mainClone?.checkouts.some(checkout => checkout.path === legitWorktree && checkout.createdBy === "claude")).toBe(true);
  });

  it("blocks untrusted embedded bare clones in tidy/lost cleanupProjects and fetchCleanupClones while fetching valid clones with hardened git flags (rows 4, 17)", async () => {
    const { repo, remote } = await createRepoWithRemote("cleanup");
    const embedded = join(repo, ".claude", "worktrees", "payload");
    createInertEmbeddedBareLayout(embedded, "\tsshCommand = false\n[remote \"origin\"]\n\turl = ssh://invalid.example/repo.git\n");

    const mirror = join(root, "mirror.git");
    await git(root, "clone", "--mirror", remote, mirror);

    const embeddedClone = stubEmbeddedBareClone(embedded);
    const configDir = join(process.env.XDG_CONFIG_HOME!, "good-gh");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "config.json"), JSON.stringify({ project_roots: [root], host_worktree_dirs: {} }));
    await updateProjectIndex(index => ({ ...index, clones: [embeddedClone] }), configDir);

    const selected = await cleanupProjects([], true);
    expect(selected.clones.map(clone => clone.commonDir)).not.toContain(embedded);
    expect(selected.clones.map(clone => clone.commonDir)).toContain(join(repo, ".git"));

    const validInventory = (await discoverProjects({ registered: [mirror], config: { ...DEFAULT_CONFIG, project_roots: [repo], host_worktree_dirs: {} } })).clones;
    const embeddedCalls: Array<{ cwd?: string; argv: string[] }> = [];
    const fetchArgvs: string[][] = [];
    const originalSpawn = Bun.spawn;
    Bun.spawn = ((argv: string[], options?: { cwd?: string }) => {
      if (options?.cwd && realpathSync.native(options.cwd) === embedded) {
        embeddedCalls.push({ cwd: options.cwd, argv: [...argv] });
        return fakeSubprocess(1, "", "mock blocked embedded git call");
      }
      if (argv[0] === "git" && argv.includes("fetch")) fetchArgvs.push([...argv]);
      return originalSpawn(argv, options as Parameters<typeof Bun.spawn>[1]);
    }) as typeof Bun.spawn;

    try {
      await fetchCleanupClones([embeddedClone, ...validInventory], "tidy", new AbortController().signal);
      await fetchCleanupClones([embeddedClone], "lost", new AbortController().signal);
    } finally {
      Bun.spawn = originalSpawn;
    }

    expect(embeddedCalls).toEqual([]);
    expect(fetchArgvs.length).toBeGreaterThanOrEqual(2);
    for (const argv of fetchArgvs) {
      expect(argv).toContain("safe.bareRepository=explicit");
      expect(argv).toContain("protocol.ext.allow=never");
      expect(argv).toContain("core.sshCommand=ssh -oBatchMode=yes");
    }
  });

  it("evicts embedded bare clones from the index and skips them before git/fetch in syncProjects with ext transport disabled (row 18)", async () => {
    const { repo } = await createRepoWithRemote("sync-proj");
    const embedded = join(repo, ".claude", "worktrees", "payload");
    createInertEmbeddedBareLayout(embedded, "[protocol \"ext\"]\n\tallow = always\n[remote \"origin\"]\n\turl = ext::inert-noop\n");

    const embeddedClone = stubEmbeddedBareClone(embedded);
    const configDir = join(root, "sync-cfg");
    const cfg = { ...DEFAULT_CONFIG, project_roots: [root], host_worktree_dirs: {} };
    await updateProjectIndex(index => ({ ...index, clones: [embeddedClone] }), configDir);
    const refreshed = await refreshProjectIndex({ configDir, config: cfg });
    expect(refreshed.clones.map(clone => clone.commonDir)).not.toContain(embedded);

    const validClone = refreshed.clones.find(clone => clone.commonDir === join(repo, ".git"));
    expect(validClone).toBeDefined();

    const embeddedCalls: string[][] = [];
    const fetchArgvs: string[][] = [];
    const originalSpawn = Bun.spawn;
    Bun.spawn = ((argv: string[], options?: { cwd?: string }) => {
      if (options?.cwd && realpathSync.native(options.cwd) === embedded) {
        embeddedCalls.push([...argv]);
        return fakeSubprocess(1, "", "mock blocked embedded sync call");
      }
      if (argv[0] === "git" && argv.includes("fetch")) fetchArgvs.push([...argv]);
      return originalSpawn(argv, options as Parameters<typeof Bun.spawn>[1]);
    }) as typeof Bun.spawn;

    try {
      const result = await syncProjects([embeddedClone, validClone!], { config: cfg });
      expect(embeddedCalls).toEqual([]);
      expect(result.clones.find(row => row.commonDir === embedded)).toMatchObject({ outcome: "skipped", reason: "untrusted-bare-repository", fetches: [] });
      expect(result.clones.find(row => row.commonDir === validClone!.commonDir)?.fetches).toEqual([{ remote: "origin", outcome: "updated" }]);
    } finally {
      Bun.spawn = originalSpawn;
    }

    expect(fetchArgvs).toHaveLength(1);
    expect(fetchArgvs[0]).toContain("protocol.ext.allow=never");
    expect(fetchArgvs[0]).toContain("safe.bareRepository=explicit");
  });

  it("refuses projectHistory on embedded bare repos and disables signature verification on valid history reads (row 20)", async () => {
    const { repo } = await createRepoWithRemote("history-proj");
    const embedded = join(repo, ".claude", "worktrees", "demo");
    createInertEmbeddedBareLayout(embedded, "[log]\n\tshowSignature = true\n[gpg]\n\tprogram = /nonexistent/inert-gpg\n");

    const topBare = join(root, "copy.git");
    await git(root, "clone", "--bare", repo, topBare);
    const cfg = { ...DEFAULT_CONFIG, project_roots: [root], host_worktree_dirs: {} };
    const discovered = await discoverProjects({ config: cfg });
    expect(discovered.clones.map(clone => clone.commonDir)).not.toContain(embedded);
    const validBare = discovered.clones.find(clone => clone.commonDir === topBare);
    expect(validBare).toBeDefined();

    const validStatus = await readCloneStatus(validBare!);
    const embeddedClone = stubEmbeddedBareClone(embedded);
    const stubStatus: CloneStatus = {
      commonDir: embedded,
      checkouts: [],
      stashes: { state: "ok", value: 0, observedAt: new Date().toISOString() },
      unpublished: { state: "ok", value: [], observedAt: new Date().toISOString() },
      mergedBranches: { state: "ok", value: [], observedAt: new Date().toISOString() },
      newestStash: { state: "ok", value: null, observedAt: new Date().toISOString() },
      lastCommit: { state: "ok", value: { oid: "a".repeat(40), subject: "inert", committedAt: new Date().toISOString() }, observedAt: new Date().toISOString() },
    };

    const embeddedCalls: string[][] = [];
    const validLogArgvs: string[][] = [];
    const originalSpawn = Bun.spawn;
    Bun.spawn = ((argv: string[], options?: { cwd?: string }) => {
      if (options?.cwd && realpathSync.native(options.cwd) === embedded) {
        embeddedCalls.push([...argv]);
        return fakeSubprocess(0, "", "");
      }
      if (argv[0] === "git" && argv.includes("log")) validLogArgvs.push([...argv]);
      return originalSpawn(argv, options as Parameters<typeof Bun.spawn>[1]);
    }) as typeof Bun.spawn;

    try {
      const blocked = await projectHistory(embeddedClone, stubStatus);
      expect(embeddedCalls).toEqual([]);
      expect(blocked.recent.state).toBe("unknown");

      const validHistory = await projectHistory(validBare!, validStatus);
      expect(validHistory.recent).toMatchObject({ state: "ok", value: [{ subject: "initial" }] });
    } finally {
      Bun.spawn = originalSpawn;
    }

    expect(validLogArgvs.length).toBeGreaterThanOrEqual(1);
    for (const argv of validLogArgvs) {
      expect(argv).toContain("log.showSignature=false");
      expect(argv).toContain("--no-show-signature");
    }
  });

  it("supports bare worktree hubs, .bare/.git-file layouts, separate git dirs, and host-managed worktrees while rejecting nested .bare by name alone", async () => {
    // Enable safe.bareRepository=explicit in synthetic global gitconfig to verify supported Git >= 2.38 behavior.
    writeFileSync(process.env.GIT_CONFIG_GLOBAL!, "[safe]\n\tbareRepository = explicit\n");
    const { repo: seed, remote } = await createRepoWithRemote("seed");

    // 1. Ordinary top-level bare clone with both a normal worktree and a host-managed worktree.
    const bareHub = join(root, "bare-hub.git");
    await git(root, "clone", "--bare", remote, bareHub);
    const bareWt = join(root, "bare-hub-main");
    await git(root, "--git-dir", bareHub, "worktree", "add", bareWt, "main");
    const hostRoot = join(root, "host-t3");
    const bareHostWt = join(hostRoot, "bare-hub", "feat");
    mkdirSync(join(hostRoot, "bare-hub"), { recursive: true });
    await git(root, "--git-dir", bareHub, "worktree", "add", "-b", "feat", bareHostWt, "main");

    // 2. Common `.git` file -> `.bare` hub layout with a linked worktree.
    const dotBareHub = join(root, "dotbare-hub");
    mkdirSync(dotBareHub, { recursive: true });
    const dotBareDir = join(dotBareHub, ".bare");
    await git(root, "clone", "--bare", remote, dotBareDir);
    writeFileSync(join(dotBareHub, ".git"), "gitdir: ./.bare\n");
    const dotBareWt = join(dotBareHub, "main");
    await git(dotBareHub, "worktree", "add", dotBareWt, "main");

    // 3. Separate Git directories: external and host-managed.
    const sepMeta = join(root, "separate-meta");
    const sepWorktree = join(root, "separate-wt");
    await git(root, "init", "-b", "main", "--separate-git-dir", sepMeta, sepWorktree);
    await git(sepWorktree, "config", "user.name", "Fixture");
    await git(sepWorktree, "config", "user.email", "fixture@example.invalid");
    writeFileSync(join(sepWorktree, "README.md"), "separate\n");
    await git(sepWorktree, "add", ".");
    await git(sepWorktree, "commit", "-m", "separate initial");
    await git(sepWorktree, "remote", "add", "origin", remote);
    await git(sepWorktree, "fetch", "origin");

    const hostSepWorktree = join(hostRoot, "host-sep-wt");
    const hostSepMeta = join(hostSepWorktree, ".git-meta");
    await git(root, "init", "-b", "main", "--separate-git-dir", hostSepMeta, hostSepWorktree);
    await git(hostSepWorktree, "config", "user.name", "Fixture");
    await git(hostSepWorktree, "config", "user.email", "fixture@example.invalid");
    writeFileSync(join(hostSepWorktree, "README.md"), "host separate\n");
    await git(hostSepWorktree, "add", ".");
    await git(hostSepWorktree, "commit", "-m", "host separate initial");

    // 4. Negative controls: nested `.bare` inside a normal repo (never trusted by name alone),
    // and symlinked `.git` file pointing to `.bare`.
    const nestedDotBare = join(seed, ".bare");
    createInertEmbeddedBareLayout(nestedDotBare, "[core]\n\tsshCommand = false\n");
    const symlinkHub = join(root, "symlink-hub");
    mkdirSync(symlinkHub, { recursive: true });
    const symlinkTargetBare = join(symlinkHub, ".bare");
    createInertEmbeddedBareLayout(symlinkTargetBare, "[core]\n\tsshCommand = false\n");
    const realGitPointer = join(root, "real-pointer");
    writeFileSync(realGitPointer, "gitdir: ./.bare\n");
    if (process.platform !== "win32") symlinkSync(realGitPointer, join(symlinkHub, ".git"));

    const cfg = { ...DEFAULT_CONFIG, project_roots: [root], host_worktree_dirs: { t3: hostRoot } };
    const discovered = await discoverProjects({ config: cfg });
    const byCommonDir = new Map(discovered.clones.map(clone => [clone.commonDir, clone]));

    expect(byCommonDir.has(bareHub)).toBe(true);
    expect(byCommonDir.has(dotBareDir)).toBe(true);
    expect(byCommonDir.has(sepMeta)).toBe(true);
    expect(byCommonDir.has(hostSepMeta)).toBe(true);
    expect(byCommonDir.has(nestedDotBare)).toBe(false);
    if (process.platform !== "win32") expect(byCommonDir.has(symlinkTargetBare)).toBe(false);

    // Legitimate clones work through status, history, and sync without being rejected.
    for (const dir of [bareHub, dotBareDir, sepMeta, hostSepMeta]) {
      const clone = byCommonDir.get(dir)!;
      const status = await readCloneStatus(clone);
      expect(status.lastCommit.state).toBe("ok");
      const history = await projectHistory(clone, status);
      expect(history.recent.state).toBe("ok");
    }

    const syncResult = await syncProjects([byCommonDir.get(bareHub)!, byCommonDir.get(dotBareDir)!, byCommonDir.get(sepMeta)!], { config: cfg });
    for (const row of syncResult.clones) {
      expect(row.outcome).not.toBe("failed");
      if (row.outcome === "skipped") expect(row.reason).not.toBe("untrusted-bare-repository");
    }
    expect(syncResult.clones.find(row => row.commonDir === bareHub)?.fetches).toEqual([{ remote: "origin", outcome: "updated" }]);
    expect(syncResult.clones.find(row => row.commonDir === dotBareDir)?.fetches).toEqual([{ remote: "origin", outcome: "updated" }]);

    // Nested `.bare` inside a normal repo stays blocked in status and sync even if injected as a stub.
    const nestedStub = stubEmbeddedBareClone(nestedDotBare);
    expect((await readCloneStatus(nestedStub)).lastCommit.state).toBe("unknown");
    const blockedSync = await syncProjects([nestedStub], { config: cfg });
    expect(blockedSync.clones[0]).toMatchObject({ outcome: "skipped", reason: "untrusted-bare-repository" });
  });

  it("preserves approved user SSH settings while blocking repo-local core.sshCommand and retaining noninteractive defaults", async () => {
    const { repo } = await createRepoWithRemote("ssh-compat");
    const commonDir = join(repo, ".git");
    await git(repo, "config", "core.sshCommand", "echo REPO_LOCAL_MUST_NOT_RUN");

    // 1. Default when user has no SSH overrides: safe noninteractive default blocks repo-local config.
    expect(await resolveApprovedSshCommand(commonDir)).toBe("ssh -oBatchMode=yes");

    // 2. Approved global core.sshCommand (synthetic temp GIT_CONFIG_GLOBAL) is respected; repo-local is ignored.
    const globalCfg = join(root, "ssh-gitconfig");
    writeFileSync(globalCfg, "[core]\n\tsshCommand = ssh -i /synthetic/global_key -o IdentitiesOnly=yes\n");
    process.env.GIT_CONFIG_GLOBAL = globalCfg;
    expect(await resolveApprovedSshCommand(commonDir)).toBe("ssh -i /synthetic/global_key -o IdentitiesOnly=yes");

    // 3. Explicit GIT_SSH_COMMAND takes precedence over global config and repo-local config.
    process.env.GIT_SSH_COMMAND = "ssh -F /synthetic/user_ssh_config";
    expect(await resolveApprovedSshCommand(commonDir)).toBe("ssh -F /synthetic/user_ssh_config");

    // Verify safeTrackingFetch passes the approved SSH command and keeps noninteractive env guards.
    let capturedArgv: string[] = [];
    let capturedEnv: Record<string, string | undefined> = {};
    const originalSpawn = Bun.spawn;
    Bun.spawn = ((argv: string[], options?: { env?: Record<string, string | undefined> }) => {
      if (argv[0] === "git" && argv.includes("fetch")) {
        capturedArgv = [...argv];
        capturedEnv = { ...(options?.env ?? {}) };
      }
      return originalSpawn(argv, options as Parameters<typeof Bun.spawn>[1]);
    }) as typeof Bun.spawn;
    try {
      await safeTrackingFetch(commonDir, "origin", Date.now() + 30_000);
    } finally {
      Bun.spawn = originalSpawn;
    }

    expect(capturedArgv).toContain("core.sshCommand=ssh -F /synthetic/user_ssh_config");
    expect(capturedArgv).not.toContain("core.sshCommand=echo REPO_LOCAL_MUST_NOT_RUN");
    expect(capturedEnv.GIT_SSH_COMMAND).toBe("ssh -F /synthetic/user_ssh_config");
    expect(capturedEnv.SSH_ASKPASS).toBe("");
    expect(capturedEnv.SSH_ASKPASS_REQUIRE).toBe("never");
    expect(capturedEnv.GIT_TERMINAL_PROMPT).toBe("0");
  });
});

describe("approved file and directory symlink boundaries (rows 16, 52)", () => {
  it.skipIf(process.platform === "win32")("rejects symlinked issue-plan files and parent directories while exposing resolved source for valid plans (row 16)", async () => {
    const outside = join(root, "outside");
    const repo = join(root, "repo");
    mkdirSync(outside, { recursive: true });
    mkdirSync(repo, { recursive: true });
    const privateFile = join(outside, "private.txt");
    writeFileSync(privateFile, "INERT_PRIVATE_FIXTURE\n");
    const validPlan = join(repo, "valid-plan.md");
    writeFileSync(validPlan, "# Valid Plan\n\nSafe content.\n");
    symlinkSync(privateFile, join(repo, "plan-link.md"));
    symlinkSync(outside, join(repo, "linked-dir"));

    expect(readAttachmentBodyFile("valid-plan.md", repo)).toBe("# Valid Plan\n\nSafe content.\n");
    expect(() => readAttachmentBodyFile("plan-link.md", repo)).toThrow(/symlink/i);
    expect(() => readAttachmentBodyFile("linked-dir/private.txt", repo)).toThrow(/symlink/i);
    expect(() => readAttachmentBodyFile(join(repo, "linked-dir", "private.txt"), root)).toThrow(/symlink/i);

    const listEmpty: FixtureResponse = { prefix: ["issue", "artifact", "list", "42", "--type", "plan"], stdout: "[]" };
    for (const badPath of ["plan-link.md", "linked-dir/private.txt"]) {
      const rejected = await runFixture(["issue", "plan", "42", badPath, "--dry-run", "--agent", "--repo", "fixture/repo"], { root, cwd: repo, responses: [listEmpty] });
      expect(rejected.exitCode).toBe(1);
      expect(rejected.calls.some(call => call[0] === "issue")).toBe(false);
    }

    const preview = await runFixture(["issue", "plan", "42", "valid-plan.md", "--dry-run", "--agent", "--repo", "fixture/repo"], { root, cwd: repo, responses: [listEmpty] });
    expect(preview.exitCode, preview.stderr).toBe(0);
    expect(JSON.parse(preview.stdout)).toMatchObject({ status: "planned", result: { source: realpathSync.native(validPlan) } });
  });

  it.skipIf(process.platform === "win32")("rejects ancestor symlinks in agent skill --install while preserving valid local installs (row 52)", async () => {
    const home = join(root, "home");
    const existingTarget = join(home, ".claude", "skills", "ggh");
    const checkout = join(home, "work", "repo");
    mkdirSync(existingTarget, { recursive: true });
    mkdirSync(checkout, { recursive: true });
    writeFileSync(join(existingTarget, "SKILL.md"), "existing home skill\n");
    writeFileSync(join(existingTarget, "reference.md"), "existing home ref\n");
    symlinkSync(join("..", "..", ".claude"), join(checkout, ".claude"));

    const runSkill = async (args: string[], cwd: string) => {
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GGH_|GH_|GITHUB_|GIT_|CODEX_HOME)/.test(key)));
      const child = Bun.spawn([process.execPath, join(import.meta.dir, "..", "bin", "ggh.ts"), "agent", "skill", ...args], {
        cwd,
        env: { ...env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, GGH_NO_PLUGINS: "1" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      return { stdout, stderr, code };
    };

    const blocked = await runSkill(["--install", ".claude/skills/ggh", "--force", "--yes", "--agent"], checkout);
    expect(blocked.code).toBe(1);
    expect(JSON.parse(blocked.stdout)).toMatchObject({ effects: { completed: [] } });
    expect(readFileSync(join(existingTarget, "SKILL.md"), "utf8")).toBe("existing home skill\n");
    expect(readFileSync(join(existingTarget, "reference.md"), "utf8")).toBe("existing home ref\n");

    const blockedDry = await runSkill(["--install", ".claude/skills/ggh", "--dry-run", "--agent"], checkout);
    expect(blockedDry.code).toBe(1);

    const valid = await runSkill(["--install", "valid-skills/ggh", "--yes", "--agent"], checkout);
    expect(valid.code, valid.stderr).toBe(0);
    expect(existsSync(join(checkout, "valid-skills", "ggh", "SKILL.md"))).toBe(true);
    expect(existsSync(join(checkout, "valid-skills", "ggh", "reference.md"))).toBe(true);
  });
});
