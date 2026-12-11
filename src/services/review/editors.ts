import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { parseCommandArguments, quoteShellArgument } from "../../utils/command-args.ts";
import { commandExists, run } from "../../utils/exec.ts";
import { privateTemporaryDirectory, privateTemporaryRoot } from "../private-storage.ts";

export const REVIEW_EDITOR_PROFILE_PREFIX = "review-editor-";
export const REVIEW_EDITOR_PROFILE_TTL_MS = 24 * 60 * 60 * 1000;

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function isEditorProfileLocked(dir: string, isPidAlive: (pid: number) => boolean): boolean {
  const lockPath = join(dir, "SingletonLock");
  let info;
  try {
    info = lstatSync(lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    return true;
  }
  if (!info.isSymbolicLink()) return true;
  try {
    const target = readlinkSync(lockPath);
    const match = /-(\d+)$/.exec(target);
    if (!match?.[1]) return true;
    const pid = Number.parseInt(match[1], 10);
    return isPidAlive(pid);
  } catch {
    return true;
  }
}

function newestProfileMtimeMs(dir: string, dirMtimeMs: number): number {
  let newest = dirMtimeMs;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      try {
        const child = lstatSync(join(dir, entry.name));
        if (child.mtimeMs > newest) newest = child.mtimeMs;
      } catch { /* ignore transient entry */ }
    }
  } catch { /* ignore unreadable directory */ }
  return newest;
}

/**
 * Removes stale isolated editor profiles (`review-editor-*`) once no longer active,
 * while never touching temp diff directories (`review-*`).
 */
export function cleanupStaleReviewEditorProfiles(options: {
  rootDir?: string;
  maxAgeMs?: number;
  nowMs?: number;
  isPidAlive?: (pid: number) => boolean;
} = {}): string[] {
  const rootDir = options.rootDir ?? privateTemporaryRoot();
  const maxAgeMs = options.maxAgeMs ?? REVIEW_EDITOR_PROFILE_TTL_MS;
  const nowMs = options.nowMs ?? Date.now();
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  let rootInfo;
  try {
    rootInfo = lstatSync(rootDir);
  } catch {
    return [];
  }
  if (
    !rootInfo.isDirectory() ||
    rootInfo.isSymbolicLink() ||
    (process.platform !== "win32" && (rootInfo.mode & 0o077) !== 0) ||
    (typeof process.getuid === "function" && rootInfo.uid !== process.getuid())
  ) {
    return [];
  }
  const removed: string[] = [];
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    if (!entry.name.startsWith(REVIEW_EDITOR_PROFILE_PREFIX)) continue;
    const dir = join(rootDir, entry.name);
    let info;
    try {
      info = lstatSync(dir);
    } catch {
      continue;
    }
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      (typeof process.getuid === "function" && info.uid !== process.getuid())
    ) {
      continue;
    }
    if (isEditorProfileLocked(dir, isPidAlive)) continue;
    const newest = newestProfileMtimeMs(dir, info.mtimeMs);
    if (nowMs - newest < maxAgeMs) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
      removed.push(dir);
    } catch { /* Best-effort cleanup. */ }
  }
  return removed;
}

export interface ReviewEditor {
  kind: "code" | "cursor" | "zed" | "difftool";
  command: string;
  args: string[];
}

export function detectReviewEditor(env = process.env, available = commandExists): ReviewEditor | undefined {
  function parse(value: string | undefined, explicit = false): ReviewEditor | undefined {
    const trimmed = value?.trim();
    if (!trimmed) return undefined;
    const argv = isAbsolute(trimmed) && existsSync(trimmed) && statSync(trimmed).isFile() ? [trimmed] : parseCommandArguments(trimmed);
    const [command, ...args] = argv;
    if (!command || !available(command)) {
      if (explicit) throw new Error("GGH_REVIEW_EDITOR is not executable.");
      return undefined;
    }
    const name = basename(command).replace(/\.(exe|cmd|bat)$/i, "").toLowerCase();
    const kind = name === "code" || name === "cursor" || name === "zed" ? name : "difftool";
    if (!explicit && kind === "difftool" && !["idea", "subl", "sublime_text", "mate", "gvim", "mvim", "gedit", "kate"].includes(name)) return undefined;
    return { kind, command, args: args.filter(arg => !["--wait", "-w", "--foreground"].includes(arg)) };
  }
  if (env.GGH_REVIEW_EDITOR) return parse(env.GGH_REVIEW_EDITOR, true);
  for (const value of [env.VISUAL, env.EDITOR, "code", "cursor", "zed", "idea"]) {
    const editor = parse(value);
    if (editor) return editor;
  }
  return undefined;
}

export function editorInvocation(
  editor: ReviewEditor,
  checkout: string,
  pairs: Array<[string, string]>,
  incremental: boolean,
  isolatedDir?: string,
): string[] {
  if (editor.kind === "code" || editor.kind === "cursor") {
    const first = pairs[0];
    if (!first) return [];
    return [
      editor.command,
      ...editor.args,
      "--disable-extensions",
      ...(isolatedDir ? ["--user-data-dir", isolatedDir] : []),
      "--new-window",
      "--diff",
      ...first,
    ];
  }
  if (editor.kind === "zed") return [editor.command, ...editor.args, ...pairs.flatMap(pair => ["--diff", ...pair])];
  if (incremental && pairs.length === 0) return [];
  return [editor.command, ...editor.args, checkout];
}

export async function launchReviewGui(argv: string[], cwd: string): Promise<void> {
  if (!argv.length) return;
  const child = Bun.spawn(argv, { cwd, detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  child.unref();
}

export async function materializeReviewPairs(cwd: string, from: string, head: string, files: string[]): Promise<Array<[string, string]>> {
  const root = privateTemporaryDirectory("review-");
  const exec = promisify(execFile);
  const pairs: Array<[string, string]> = [];
  const changes = (await run("git", ["diff", "--no-ext-diff", "--no-textconv", "--name-status", "-z", "--find-renames", from, head, "--"], { cwd })).stdout.split("\0");
  const oldPaths = new Map<string, string>();
  for (let i = 0; i < changes.length;) {
    const status = changes[i++];
    const path = changes[i++];
    if (status?.startsWith("R")) {
      const next = changes[i++];
      if (path !== undefined && next !== undefined) oldPaths.set(next, path);
    }
  }
  // File names from git are untrusted. Use indexed temp paths, never repository paths.
  for (const [index, file] of files.entries()) {
    const pair: [string, string] = [join(root, "base", String(index), basename(file)), join(root, "head", String(index), basename(file))];
    for (const [side, revision] of [[0, from], [1, head]] as const) {
      const path = pair[side];
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const sourcePath = side === 0 ? oldPaths.get(file) ?? file : file;
      const listed = await run("git", ["ls-tree", "-z", revision, "--", `:(literal)${sourcePath}`], { cwd });
      const [mode, , oid] = listed.stdout.split("\t")[0]!.split(" ");
      const content = mode === "160000" ? Buffer.from(`Subproject commit ${oid}\n`)
        : listed.stdout ? (await exec("git", ["cat-file", "blob", `${revision}:${sourcePath}`], { cwd, encoding: "buffer", timeout: 30_000, maxBuffer: 64 * 1024 * 1024 })).stdout
        : Buffer.alloc(0);
      writeFileSync(path, content, { mode: 0o600 });
    }
    pairs.push(pair);
  }
  return pairs;
}

export async function openReviewEditor(input: {
  editor: ReviewEditor; cwd: string; from: string; head: string; files: string[]; incremental: boolean;
}): Promise<string | undefined> {
  const { editor, cwd, from, head, files, incremental } = input;
  if (!files.length) return undefined;
  if (editor.kind === "code" || editor.kind === "cursor") {
    try { cleanupStaleReviewEditorProfiles(); } catch { /* Best-effort cleanup never blocks review launch. */ }
    const pairs = await materializeReviewPairs(cwd, from, head, files);
    if (!pairs.length) return undefined;
    const isolatedDir = privateTemporaryDirectory(REVIEW_EDITOR_PROFILE_PREFIX);
    let launched = 0;
    try {
      for (const [index, pair] of pairs.entries()) {
        const argv = index === 0
          ? editorInvocation(editor, cwd, [pair], incremental, isolatedDir)
          : [editor.command, ...editor.args, "--disable-extensions", "--user-data-dir", isolatedDir, "--diff", ...pair];
        await launchReviewGui(argv, isolatedDir);
        launched++;
      }
    } catch (error) {
      if (launched === 0) {
        try { rmSync(isolatedDir, { recursive: true, force: true }); } catch { /* ignore cleanup error */ }
      }
      throw error;
    }
    return undefined;
  }
  if (editor.kind === "zed") {
    const pairs = await materializeReviewPairs(cwd, from, head, files);
    const pairRoot = pairs[0] ? dirname(pairs[0][0]) : cwd;
    await launchReviewGui(editorInvocation(editor, cwd, pairs, incremental), pairRoot);
    return undefined;
  }
  const configured = await run("git", ["config", "--get", "diff.tool"], { cwd, reject: false });
  const args = ["difftool", "-y", "--dir-diff"];
  if (configured.exitCode !== 0) {
    if (basename(editor.command).replace(/\.exe$/i, "") !== "idea") throw new Error("Configure git diff.tool and difftool.<tool>.cmd for this editor, or use --pager.");
    args.push(`--extcmd=${[editor.command, ...editor.args, "diff"].map(quoteShellArgument).join(" ")}`);
  }
  // --no-symlinks prevents a directory diff tool from editing worktree files.
  await launchReviewGui(["git", ...args, "--no-symlinks", from, head, "--"], cwd);
  return undefined;
}
