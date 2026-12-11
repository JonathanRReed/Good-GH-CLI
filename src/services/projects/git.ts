import { availableParallelism } from "node:os";
import { join } from "node:path";
import { quoteShellArgument } from "../../utils/command-args.ts";
import { NON_INTERACTIVE_ENV } from "../git/exec.ts";
import { worktreeList, type WorktreeInfo } from "../git/worktree.ts";
import { run, type RunOptions, type RunResult } from "../../utils/exec.ts";
import { isEmbeddedBarePath } from "./hosts.ts";
import { repositoryDirectoryKind } from "./paths.ts";

const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";
export const DEFAULT_PROJECT_SSH_COMMAND = "ssh -oBatchMode=yes";

// Inventory must neither inherit another checkout's GIT_DIR nor refresh indexes.
export const inventoryGitOptions: RunOptions = {
  envAllowlist: ["GIT_OPTIONAL_LOCKS", "GIT_NO_LAZY_FETCH", "GIT_TERMINAL_PROMPT"], env: { GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
};

const sshConfigOptions: RunOptions = {
  envAllowlist: ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM", "XDG_CONFIG_HOME", "GIT_OPTIONAL_LOCKS", "GIT_NO_LAZY_FETCH", "GIT_TERMINAL_PROMPT"],
  env: { GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
};

/** Network operations preserve credential helpers, but never prompt for SSH input. */
export const projectNetworkOptions: RunOptions = {
  envAllowlist: ["SSH_AUTH_SOCK", "GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GH_HOST", "GH_CONFIG_DIR", "GH_PROMPT_DISABLED", "GIT_TERMINAL_PROMPT", "GIT_ASKPASS", "GCM_INTERACTIVE", "SSH_ASKPASS", "SSH_ASKPASS_REQUIRE", "GIT_SSH_COMMAND", "GIT_SSH", "GIT_SSH_VARIANT", "GIT_NO_LAZY_FETCH"],
  env: { ...NON_INTERACTIVE_ENV, GH_PROMPT_DISABLED: "1", GIT_NO_LAZY_FETCH: "1", GIT_SSH_COMMAND: DEFAULT_PROJECT_SSH_COMMAND },
};
export function projectLockPath(commonDir: string): string { return join(commonDir, "ggh.lock"); }

export function bareGitArgs(cwd: string, allowBare?: boolean): string[] {
  const kind = repositoryDirectoryKind(cwd);
  if (!kind) return [];
  // Older Git also requires explicit selection inside a normal checkout's .git.
  if (kind === "checkout" || allowBare === true) return ["--git-dir", cwd];
  if (allowBare === false || isEmbeddedBarePath(cwd)) {
    throw new Error(`Refusing untrusted embedded bare repository: ${cwd}. Register it explicitly with ggh projects register to allow.`);
  }
  return ["--git-dir", cwd];
}

export async function projectWorktreeList(
  cwd: string,
  options: Omit<RunOptions, "cwd"> & { allowBare?: boolean } = {},
): Promise<WorktreeInfo[]> {
  const { allowBare, ...runOptions } = options;
  const bareArgs = bareGitArgs(cwd, allowBare);
  const gitDir = bareArgs[0] === "--git-dir" ? bareArgs[1] : undefined;
  return worktreeList(cwd, { ...runOptions, ...(gitDir ? { gitDir } : {}) });
}

/**
 * Resolves the user's approved SSH command without ever honoring repository-local `.git/config`.
 * Precedence matches Git: `GIT_SSH_COMMAND` env > global/system `core.sshCommand` > `GIT_SSH` env > batch-mode default.
 */
export async function resolveApprovedSshCommand(
  cwd: string,
  options: { allowBare?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<string> {
  const sourceEnv = options.env ?? process.env;
  const envCommand = sourceEnv.GIT_SSH_COMMAND?.trim();
  if (envCommand) return envCommand;

  const bareArgs = bareGitArgs(cwd, options.allowBare);
  const configEnv: NodeJS.ProcessEnv = { ...sshConfigOptions.env };
  for (const key of ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM", "XDG_CONFIG_HOME", "HOME", "USERPROFILE"] as const) {
    if (options.env && key in options.env) configEnv[key] = options.env[key];
  }
  const result = await run("git", [
    "--no-replace-objects",
    "-c", "safe.bareRepository=explicit",
    "-c", "core.fsmonitor=false",
    "-c", `core.hooksPath=${NULL_DEVICE}`,
    ...bareArgs,
    "config", "--show-scope", "--includes", "--null", "--get-all", "core.sshCommand",
  ], { ...sshConfigOptions, env: configEnv, cwd, timeoutMs: 2000, reject: false });

  if (result.exitCode === 0 && result.stdout) {
    const parts = result.stdout.split("\0");
    let approved: string | undefined;
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const scope = parts[i];
      const value = parts[i + 1]?.trim();
      if ((scope === "system" || scope === "global") && value) approved = value;
    }
    if (approved) return approved;
  }

  const envGitSsh = sourceEnv.GIT_SSH?.trim();
  if (envGitSsh) return quoteShellArgument(envGitSsh);

  return DEFAULT_PROJECT_SSH_COMMAND;
}

export function projectNetworkRunOptions(sshCommand: string): RunOptions {
  return {
    ...projectNetworkOptions,
    env: { ...projectNetworkOptions.env, GIT_SSH_COMMAND: sshCommand },
  };
}

/** Prune only tracking refs, including in bare clones with mirror refspecs. */
export async function safeTrackingFetch(commonDir: string, remote: string, deadline: number, options: { allowBare?: boolean } = {}): Promise<void> {
  const timeoutMs = deadline - Date.now();
  if (timeoutMs <= 0) throw new Error("Project fetch deadline exceeded");
  const bareArgs = bareGitArgs(commonDir, options.allowBare);
  const sshCommand = await resolveApprovedSshCommand(commonDir, { allowBare: options.allowBare });
  await run("git", [
    "-c", "safe.bareRepository=explicit",
    "-c", "core.fsmonitor=false",
    "-c", `core.hooksPath=${NULL_DEVICE}`,
    "-c", "submodule.recurse=false",
    "-c", "protocol.ext.allow=never",
    "-c", `core.sshCommand=${sshCommand}`,
    ...bareArgs,
    "fetch", "--prune", "--atomic", "--no-tags", "--no-prune-tags", "--refmap=", "--no-recurse-submodules", "--no-auto-maintenance", "--", remote, `+refs/heads/*:refs/remotes/${remote}/*`,
  ], { ...projectNetworkRunOptions(sshCommand), cwd: commonDir, timeoutMs });
}

export async function projectGit(cwd: string, args: string[], deadline = Date.now() + 3000, input?: string, options: { allowBare?: boolean } = {}): Promise<RunResult> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("Project deadline exceeded");
  const bareArgs = args.includes("--git-dir") ? [] : bareGitArgs(cwd, options.allowBare);
  return run("git", [
    "--no-replace-objects",
    "-c", "safe.bareRepository=explicit",
    "-c", "core.fsmonitor=false",
    "-c", `core.hooksPath=${NULL_DEVICE}`,
    "-c", "log.showSignature=false",
    "-c", "protocol.ext.allow=never",
    ...bareArgs,
    ...args,
  ], { ...inventoryGitOptions, cwd, timeoutMs: remaining, input });
}

export function gitLine(text: string): string { return text.replace(/\r?\n$/, ""); }

export async function projectPool<T, R>(items: readonly T[], worker: (item: T) => Promise<R>, concurrency = Math.min(16, availableParallelism())): Promise<R[]> {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 64) throw new Error("Project workers must be between 1 and 64.");
  const results: R[] = [];
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (;;) {
      const slot = index++;
      const item = items[slot];
      if (item === undefined) return;
      results[slot] = await worker(item);
    }
  }));
  return results;
}
