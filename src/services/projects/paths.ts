import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

const MAX_GIT_POINTER_BYTES = 4096;

function isDarwinRootAlias(path: string): boolean {
  return process.platform === "darwin" && (path === "/tmp" || path === "/var" || path === "/etc");
}

function hasSymlinkSegment(startBase: string, target: string): boolean {
  let current = startBase;
  for (const segment of relative(startBase, target).split(/[\\/]+/).filter(Boolean)) {
    current = join(current, segment);
    if (isDarwinRootAlias(current)) continue;
    try {
      const info = lstatSync(current);
      if (info.isSymbolicLink()) return true;
    } catch {
      return true;
    }
  }
  return false;
}

export function projectPath(path: string): string {
  const expanded = path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
  const absolute = resolve(expanded);
  try { return realpathSync.native(absolute); } catch { return absolute; }
}

export function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

export function samePath(left: string, right: string): boolean {
  const a = projectPath(left);
  const b = projectPath(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function repositoryDirectoryKind(path: string): "checkout" | "bare" | null {
  const canonical = projectPath(path);
  if (existsSync(join(canonical, ".git"))) return null;
  if (!["HEAD", "objects", "refs"].every(entry => existsSync(join(canonical, entry)))) return null;
  return basename(canonical) === ".git" ? "checkout" : "bare";
}

export function isBareDirectory(path: string): boolean {
  return repositoryDirectoryKind(path) === "bare";
}

/** Resolves a local `.git` gitdir pointer file without trusting symlinked `.git` files or symlinked target paths. */
export function resolveGitFileTarget(checkoutDir: string): string | null {
  const gitMarker = join(checkoutDir, ".git");
  let info;
  try {
    info = lstatSync(gitMarker);
  } catch {
    return null;
  }
  if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_GIT_POINTER_BYTES) return null;
  let content: string;
  try {
    content = readFileSync(gitMarker, "utf8");
  } catch {
    return null;
  }
  const firstLine = content.split(/\r?\n/, 1)[0] ?? "";
  if (!firstLine.startsWith("gitdir: ")) return null;
  const rawTarget = firstLine.slice(8).trim();
  if (!rawTarget) return null;
  const canonicalCheckout = projectPath(checkoutDir);
  const resolvedTarget = resolve(canonicalCheckout, rawTarget);
  const startBase = within(canonicalCheckout, resolvedTarget) ? canonicalCheckout : parse(resolvedTarget).root;
  if (hasSymlinkSegment(startBase, resolvedTarget)) return null;
  try {
    const targetInfo = lstatSync(resolvedTarget);
    if (targetInfo.isSymbolicLink() || !targetInfo.isDirectory()) return null;
    return realpathSync.native(resolvedTarget);
  } catch {
    return null;
  }
}

/** True when `checkoutDir/.git` is a regular gitdir pointer file that resolves to `commonDir`. */
export function gitFileResolvesToCommonDir(checkoutDir: string, commonDir: string): boolean {
  const gitDir = resolveGitFileTarget(checkoutDir);
  if (!gitDir) return false;
  if (samePath(gitDir, commonDir)) return true;
  const pointer = join(gitDir, "commondir");
  let info;
  try {
    info = lstatSync(pointer);
  } catch {
    return false;
  }
  if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_GIT_POINTER_BYTES) return false;
  try {
    const raw = (readFileSync(pointer, "utf8").split(/\r?\n/, 1)[0] ?? "").trim();
    if (!raw) return false;
    const resolvedCommon = resolve(gitDir, raw);
    const startBase = within(gitDir, resolvedCommon) ? gitDir : parse(resolvedCommon).root;
    if (hasSymlinkSegment(startBase, resolvedCommon)) return false;
    const commonInfo = lstatSync(resolvedCommon);
    if (commonInfo.isSymbolicLink() || !commonInfo.isDirectory()) return false;
    return samePath(realpathSync.native(resolvedCommon), commonDir);
  } catch {
    return false;
  }
}

/** Returns an enclosing working tree when `path` sits inside its tracked tree (not inside its own `.git` or `.git` file target). */
export function enclosingCheckout(path: string, roots: readonly string[] = []): string | null {
  const canonical = projectPath(path);
  const canonicalRoots = roots.map(projectPath);
  const scopedToRoots = canonicalRoots.some(root => within(root, canonical));
  const home = projectPath(homedir());
  let current = dirname(canonical);
  for (;;) {
    if (scopedToRoots && !canonicalRoots.some(root => within(root, current))) return null;
    if (!scopedToRoots && samePath(current, home)) return null;
    const gitMarker = join(current, ".git");
    if (existsSync(gitMarker) && !within(gitMarker, canonical)) {
      const gitFileTarget = resolveGitFileTarget(current);
      if (!gitFileTarget || !within(gitFileTarget, canonical)) return current;
    }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}
