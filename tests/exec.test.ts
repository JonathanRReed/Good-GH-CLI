import { describe, expect, it } from "bun:test";
import { copyFileSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killAllChildren, run } from "../src/utils/exec.ts";
import { execGitWithRetry } from "../src/services/git/exec.ts";
import { executeSnapshotCommit } from "../src/services/git/scoped-commit.ts";
import { captureStagedSnapshot, executeSplitCommits } from "../src/services/git/split.ts";
import { resetFlags, setFlags } from "../src/services/runtime.ts";

interface ChildPids {
  parent: number;
  child: number;
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function readChildPids(path: string): Promise<ChildPids | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as ChildPids;
  } catch {
    return undefined;
  }
}

async function waitForChildPids(path: string): Promise<ChildPids> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const pids = await readChildPids(path);
    if (pids && pids.parent > 0 && pids.child > 0) return pids;
    await delay(20);
  }
  throw new Error("subprocess fixture did not report its child pids");
}

async function cleanupTree(pids: ChildPids | undefined, controllerPid?: number): Promise<void> {
  if (controllerPid && process.platform === "win32") {
    const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT;
    if (systemRoot) {
      try {
        const killer = Bun.spawn([join(systemRoot, "System32", "taskkill.exe"), "/PID", String(controllerPid), "/T", "/F"], {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        });
        await Promise.race([killer.exited, delay(2_000)]);
        killer.kill("SIGKILL");
      } catch {
        // Fall through to direct cleanup.
      }
    }
  } else if (controllerPid) {
    try { process.kill(-controllerPid, "SIGKILL"); } catch { /* Already gone. */ }
  }
  if (!pids) {
    if (controllerPid) {
      try { process.kill(controllerPid, "SIGKILL"); } catch { /* Already gone. */ }
    }
    return;
  }
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT;
    if (systemRoot) {
      try {
        const killer = Bun.spawn([join(systemRoot, "System32", "taskkill.exe"), "/PID", String(pids.parent), "/T", "/F"], {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        });
        await Promise.race([killer.exited, delay(2_000)]);
        killer.kill("SIGKILL");
      } catch {
        // Fall through to direct cleanup if taskkill is unavailable.
      }
    }
  } else {
    try { process.kill(-pids.parent, "SIGKILL"); } catch { /* Already gone. */ }
  }
  for (const pid of [pids.parent, pids.child]) {
    try { process.kill(pid, "SIGKILL"); } catch { /* Already gone. */ }
  }
}

async function exerciseTreeTermination(mode: "timeout" | "killAllChildren"): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ggh-exec-tree-"));
  const heartbeatPath = join(directory, "heartbeat.log");
  const pidsPath = join(directory, "pids.json");
  const childScript = "const fs=require('node:fs');const path=process.argv[1];setInterval(()=>{fs.appendFileSync(path,'x');process.stdout.write('beat\\n')},20)";
  const parentScript = [
    "const fs=require('node:fs');const {spawn}=require('node:child_process');",
    `const child=spawn(process.execPath,['-e',${JSON.stringify(childScript)},${JSON.stringify(heartbeatPath)}],{stdio:'inherit'});`,
    `fs.writeFileSync(${JSON.stringify(pidsPath)},JSON.stringify({parent:process.pid,child:child.pid}));`,
    "setInterval(()=>{},1000);",
  ].join("");
  let pids: ChildPids | undefined;
  try {
    const execution = run(process.execPath, ["-e", parentScript], { timeoutMs: mode === "timeout" ? 500 : 0 })
      .then((result) => ({ result }), (error: unknown) => ({ error }));
    pids = await waitForChildPids(pidsPath);
    const heartbeatDeadline = Date.now() + 3_000;
    let heartbeatStarted = false;
    while (Date.now() < heartbeatDeadline) {
      try {
        if ((await readFile(heartbeatPath, "utf8")).length > 0) {
          heartbeatStarted = true;
          break;
        }
      } catch {
        // The child has not written its first heartbeat yet.
      }
      await delay(20);
    }
    expect(heartbeatStarted).toBe(true);
    if (mode === "killAllChildren") await killAllChildren();

    const completion = await Promise.race([
      execution,
      delay(8_000).then(() => undefined),
    ]);
    expect(completion).toBeDefined();
    if (!completion || !("error" in completion)) throw new Error("subprocess termination unexpectedly completed without an error");
    expect(completion.error).toBeInstanceOf(Error);
    if (mode === "timeout") expect((completion.error as Error).message).toContain("timed out");

    const stoppedAt = await readFile(heartbeatPath, "utf8").catch(() => "");
    await delay(150);
    expect(await readFile(heartbeatPath, "utf8").catch(() => "")).toBe(stoppedAt);
  } finally {
    await cleanupTree(pids);
    await rm(directory, { recursive: true, force: true });
  }
}

async function exerciseControllerExitAfterCancellation(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ggh-exec-controller-"));
  const heartbeatPath = join(directory, "heartbeat.log");
  const pidsPath = join(directory, "pids.json");
  const execModule = new URL("../src/utils/exec.ts", import.meta.url).href;
  const childScript = "const fs=require('node:fs');const path=process.argv[1];setInterval(()=>{fs.appendFileSync(path,'x');process.stdout.write('beat\\n')},20)";
  const parentScript = [
    "const fs=require('node:fs');const {spawn}=require('node:child_process');",
    `const child=spawn(process.execPath,['-e',${JSON.stringify(childScript)},${JSON.stringify(heartbeatPath)}],{stdio:'inherit'});`,
    `fs.writeFileSync(${JSON.stringify(pidsPath)},JSON.stringify({parent:process.pid,child:child.pid}));`,
    "setInterval(()=>{},1000);",
  ].join("");
  const controllerScript = [
    `const {run,killAllChildren}=await import(${JSON.stringify(execModule)});`,
    `const execution=run(process.execPath,['-e',${JSON.stringify(parentScript)}],{timeoutMs:0});execution.catch(()=>{});`,
    "const fs=require('node:fs');const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));",
    `while(!fs.existsSync(${JSON.stringify(pidsPath)}))await wait(10);`,
    `while(!fs.existsSync(${JSON.stringify(heartbeatPath)})||!fs.readFileSync(${JSON.stringify(heartbeatPath)}).length)await wait(10);`,
    "await killAllChildren();process.exit(0);",
  ].join("");
  let pids: ChildPids | undefined;
  let controllerPid: number | undefined;
  try {
    const controller = Bun.spawn([process.execPath, "-e", controllerScript], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      detached: process.platform !== "win32",
    });
    controllerPid = controller.pid;
    pids = await waitForChildPids(pidsPath);
    const heartbeatDeadline = Date.now() + 5_000;
    let heartbeatStarted = false;
    while (Date.now() < heartbeatDeadline) {
      try {
        if ((await readFile(heartbeatPath, "utf8")).length > 0) {
          heartbeatStarted = true;
          break;
        }
      } catch {
        // The child has not written its first heartbeat yet.
      }
      await delay(20);
    }
    expect(heartbeatStarted).toBe(true);
    const exitCode = await Promise.race([controller.exited, delay(8_000).then(() => undefined)]);
    expect(exitCode).toBe(0);

    const stoppedAt = await readFile(heartbeatPath, "utf8").catch(() => "");
    await delay(150);
    expect(await readFile(heartbeatPath, "utf8").catch(() => "")).toBe(stoppedAt);
  } finally {
    await cleanupTree(pids, controllerPid);
    await rm(directory, { recursive: true, force: true });
  }
}

describe("subprocess contracts", () => {
  it("captures inherited subprocess output in app JSON mode", async () => {
    resetFlags();
    setFlags({ json: true });
    try {
      const result = await run(process.execPath, ["-e", "console.log('progress');console.error('diagnostic')"], { stdio: "inherit" });
      expect(result.stdout).toBe("progress\n");
      expect(result.stderr).toBe("diagnostic\n");
    } finally { resetFlags(); }
  });
  it("inherits PATH when callers override individual environment keys", async () => {
    const result = await run(process.execPath, ["-e", "console.log(JSON.stringify([process.env.PATH, process.env.GGH_EXEC_TEST]))"], { env: { GGH_EXEC_TEST: "override" } });
    expect(JSON.parse(result.stdout)).toEqual([process.env.PATH, "override"]);
  });
  it("bounds captured output and terminates the child", async () => {
    await expect(run(process.execPath, ["-e", "process.stdout.write('x'.repeat(100000)); setInterval(()=>{},1000)"], { maxOutputBytes: 1024, timeoutMs: 3000 })).rejects.toThrow("output limit");
  });
  it("terminates timed-out processes instead of reporting success", async () => {
    await expect(run(process.execPath, ["-e", "setInterval(()=>{},1000)"], { timeoutMs: 30 })).rejects.toThrow("timed out");
  });
  it("stops a grandchild and closes inherited pipes after timeout", async () => {
    await exerciseTreeTermination("timeout");
  });
  it("stops a grandchild and closes inherited pipes when all children are killed", async () => {
    await exerciseTreeTermination("killAllChildren");
  });
  it("awaits tree cancellation before its controller exits", async () => {
    await exerciseControllerExitAfterCancellation();
  });
});

describe("subprocess hardening", () => {
  async function initRepo(dir: string): Promise<string> {
    await run("git", ["init", "-q", "-b", "main", dir]);
    return realpathSync.native(dir);
  }

  function withEnv(overrides: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
    const previous = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries(overrides)) {
      previous.set(key, process.env[key]);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return fn().finally(() => {
      for (const [key, value] of previous.entries()) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
  }

  it("drops inherited git repository override env vars when an explicit cwd is passed", async () => {
    const root = await mkdtemp(join(tmpdir(), "ggh-exec-hardening-"));
    try {
      const repoA = await initRepo(join(root, "repo-a"));
      const repoB = await initRepo(join(root, "repo-b"));
      await withEnv(
        {
          GIT_DIR: join(repoA, ".git"),
          GIT_WORK_TREE: repoA,
          GIT_INDEX_FILE: join(repoA, ".git", "index"),
          GIT_COMMON_DIR: join(repoA, ".git"),
        },
        async () => {
          const readResult = await run("git", ["rev-parse", "--show-toplevel"], { cwd: repoB });
          expect(realpathSync.native(readResult.stdout.trim())).toBe(repoB);
          const retryResult = await execGitWithRetry(["rev-parse", "--show-toplevel"], { cwd: repoB });
          expect(realpathSync.native(retryResult.stdout.trim())).toBe(repoB);
        },
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("lets explicitly passed GIT_INDEX_FILE win over the cwd scrub", async () => {
    const root = await mkdtemp(join(tmpdir(), "ggh-exec-scratch-index-"));
    try {
      const repoA = await initRepo(join(root, "repo-a"));
      const repoB = await initRepo(join(root, "repo-b"));
      const scratchIndex = join(root, "scratch.index");
      await withEnv(
        {
          GIT_DIR: join(repoA, ".git"),
          GIT_WORK_TREE: repoA,
          GIT_INDEX_FILE: join(repoA, ".git", "index"),
          GIT_COMMON_DIR: join(repoA, ".git"),
        },
        async () => {
          const readIndex = await run("git", ["rev-parse", "--git-path", "index"], {
            cwd: repoB,
            env: { GIT_INDEX_FILE: scratchIndex },
          });
          expect(readIndex.stdout.trim()).toBe(scratchIndex);
          const readTop = await run("git", ["rev-parse", "--show-toplevel"], {
            cwd: repoB,
            env: { GIT_INDEX_FILE: scratchIndex },
          });
          expect(realpathSync.native(readTop.stdout.trim())).toBe(repoB);
          const retryIndex = await execGitWithRetry(["rev-parse", "--git-path", "index"], {
            cwd: repoB,
            env: { GIT_INDEX_FILE: scratchIndex },
          });
          expect(retryIndex.stdout.trim()).toBe(scratchIndex);
        },
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("injects maintenance.auto=false and gc.auto=0 via GIT_CONFIG_COUNT without clobbering existing entries", async () => {
    const root = await mkdtemp(join(tmpdir(), "ggh-exec-gitconfig-"));
    try {
      const repo = await initRepo(join(root, "repo"));
      await withEnv(
        {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "user.name",
          GIT_CONFIG_VALUE_0: "Preserved User",
          GIT_CONFIG_KEY_1: undefined,
          GIT_CONFIG_VALUE_1: undefined,
          GIT_CONFIG_KEY_2: undefined,
          GIT_CONFIG_VALUE_2: undefined,
        },
        async () => {
          const user = await run("git", ["config", "--get", "user.name"], { cwd: repo });
          expect(user.stdout.trim()).toBe("Preserved User");
          const maintenance = await run("git", ["config", "--get", "maintenance.auto"], { cwd: repo });
          expect(maintenance.stdout.trim()).toBe("false");
          const gc = await run("git", ["config", "--get", "gc.auto"], { cwd: repo });
          expect(gc.stdout.trim()).toBe("0");
          const bare = await run("git", ["config", "--get", "safe.bareRepository"], { cwd: repo, reject: false });
          expect(bare.exitCode).not.toBe(0);
        },
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("sets GIT_TERMINAL_PROMPT=0 for non-interactive git and GH_PROMPT_DISABLED=1 for non-interactive gh", async () => {
    const execModule = new URL("../src/utils/exec.ts", import.meta.url).href;
    const clientModule = new URL("../src/services/github/client.ts", import.meta.url).href;
    const runtimeModule = new URL("../src/services/runtime.ts", import.meta.url).href;
    const probe = [
      "const seen = [];",
      "Bun.spawn = (argv, options) => {",
      "  seen.push({ cmd: argv[0], gitPrompt: options?.env?.GIT_TERMINAL_PROMPT, ghPrompt: options?.env?.GH_PROMPT_DISABLED, count: options?.env?.GIT_CONFIG_COUNT });",
      "  return { pid: 0, stdout: new Blob(['ok']).stream(), stderr: new Blob([]).stream(), exited: Promise.resolve(0), kill() {}, stdin: null };",
      "};",
      `const { run } = await import(${JSON.stringify(execModule)});`,
      `const { gh, ghGlobal, ghApi } = await import(${JSON.stringify(clientModule)});`,
      `const { setFlags } = await import(${JSON.stringify(runtimeModule)});`,
      "setFlags({ noInput: true });",
      "await run('git', ['status']);",
      "await gh(['pr', 'list']);",
      "await ghGlobal(['auth', 'status']);",
      "await ghApi(['user']);",
      "console.log(JSON.stringify(seen));",
    ].join("\n");
    const result = await run(process.execPath, ["-e", probe], {
      env: { GIT_TERMINAL_PROMPT: undefined, GH_PROMPT_DISABLED: undefined },
    });
    const seen = JSON.parse(result.stdout) as Array<{ cmd: string; gitPrompt?: string; ghPrompt?: string; count?: string }>;
    expect(seen).toEqual([
      { cmd: "git", gitPrompt: "0", ghPrompt: undefined, count: "2" },
      { cmd: "gh", gitPrompt: undefined, ghPrompt: "1", count: undefined },
      { cmd: "gh", gitPrompt: undefined, ghPrompt: "1", count: undefined },
      { cmd: "gh", gitPrompt: undefined, ghPrompt: "1", count: undefined },
    ]);
  });

  it("isolates scoped and split commits from inherited GIT_DIR and GIT_WORK_TREE pointing at another clone", async () => {
    const root = await mkdtemp(join(tmpdir(), "ggh-exec-two-clones-"));
    try {
      const setup = async (dir: string) => {
        const repo = await initRepo(dir);
        await run("git", ["config", "user.name", "Fixture"], { cwd: repo });
        await run("git", ["config", "user.email", "fixture@example.invalid"], { cwd: repo });
        await run("git", ["config", "commit.gpgsign", "false"], { cwd: repo });
        writeFileSync(join(repo, "base.txt"), "base\n");
        await run("git", ["add", "base.txt"], { cwd: repo });
        await run("git", ["commit", "-q", "-m", "initial"], { cwd: repo });
        return repo;
      };
      const repoA = await setup(join(root, "clone-a"));
      const repoB = await setup(join(root, "clone-b"));
      const headB = (await run("git", ["rev-parse", "HEAD"], { cwd: repoB })).stdout.trim();

      writeFileSync(join(repoA, "scoped.txt"), "scoped\n");
      await run("git", ["add", "scoped.txt"], { cwd: repoA });
      const scopedSnapshot = await captureStagedSnapshot(repoA);

      const poisoned = {
        GIT_DIR: join(repoB, ".git"),
        GIT_WORK_TREE: repoB,
        GIT_INDEX_FILE: join(repoB, ".git", "index"),
        GIT_COMMON_DIR: join(repoB, ".git"),
      };
      await withEnv(poisoned, async () => {
        await executeSnapshotCommit(scopedSnapshot, "feat: scoped in A", "");
      });
      expect((await run("git", ["rev-parse", "HEAD"], { cwd: repoB })).stdout.trim()).toBe(headB);
      expect((await run("git", ["log", "-1", "--format=%s"], { cwd: repoA })).stdout.trim()).toBe("feat: scoped in A");

      writeFileSync(join(repoA, "one.txt"), "one\n");
      writeFileSync(join(repoA, "two.txt"), "two\n");
      await run("git", ["add", "one.txt", "two.txt"], { cwd: repoA });
      const splitSnapshot = await captureStagedSnapshot(repoA);
      await withEnv(poisoned, async () => {
        await executeSplitCommits(splitSnapshot, [
          { subject: "feat: split one", body: "", files: ["one.txt"] },
          { subject: "feat: split two", body: "", files: ["two.txt"] },
        ]);
      });
      expect((await run("git", ["rev-parse", "HEAD"], { cwd: repoB })).stdout.trim()).toBe(headB);
      expect((await run("git", ["log", "-2", "--format=%s"], { cwd: repoA })).stdout.trim().split("\n")).toEqual([
        "feat: split two",
        "feat: split one",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("preserves inherited GIT_INDEX_FILE in ggh hook check", async () => {
    const root = await mkdtemp(join(tmpdir(), "ggh-exec-hook-index-"));
    try {
      const repo = await initRepo(join(root, "repo"));
      await run("git", ["config", "user.name", "Fixture"], { cwd: repo });
      await run("git", ["config", "user.email", "fixture@example.invalid"], { cwd: repo });
      await run("git", ["config", "commit.gpgsign", "false"], { cwd: repo });
      writeFileSync(join(repo, "clean.ts"), "export const ok = 1;\n");
      await run("git", ["add", "clean.ts"], { cwd: repo });
      await run("git", ["commit", "-q", "-m", "initial"], { cwd: repo });

      const altIndex = join(root, "alt.index");
      copyFileSync(join(repo, ".git", "index"), altIndex);
      writeFileSync(join(repo, "bad.ts"), "debugger;\n");
      await run("git", ["add", "bad.ts"], { cwd: repo, env: { GIT_INDEX_FILE: altIndex } });
      expect((await run("git", ["diff", "--cached"], { cwd: repo })).stdout).toBe("");

      const cliBin = join(import.meta.dir, "..", "bin", "ggh.ts");
      const failed = await run(process.execPath, ["run", cliBin, "hook", "check", "--json"], {
        cwd: repo,
        env: { GIT_INDEX_FILE: altIndex, GIT_DIR: join(repo, ".git") },
        reject: false,
      });
      expect(failed.exitCode).toBe(1);
      const parsed = JSON.parse(failed.stdout) as { ok: boolean; issues: Array<{ message: string }> };
      expect(parsed.ok).toBe(false);
      expect(parsed.issues.some((issue) => /debugger/i.test(issue.message))).toBe(true);

      const cleanIndex = join(root, "clean.index");
      copyFileSync(join(repo, ".git", "index"), cleanIndex);
      writeFileSync(join(repo, "good.ts"), "export const good = 2;\n");
      await run("git", ["add", "good.ts"], { cwd: repo, env: { GIT_INDEX_FILE: cleanIndex } });
      const passed = await run(process.execPath, ["run", cliBin, "hook", "check", "--json"], {
        cwd: repo,
        env: { GIT_INDEX_FILE: cleanIndex, GIT_DIR: join(repo, ".git") },
        reject: false,
      });
      expect(passed.exitCode, passed.stderr).toBe(0);
      expect(JSON.parse(passed.stdout)).toMatchObject({ ok: true, issues: [] });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
