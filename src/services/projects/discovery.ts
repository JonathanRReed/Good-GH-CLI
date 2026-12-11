import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { getConfig, type GoodGhConfig } from "../config.ts";
import { isGghCheckout } from "../git/provenance.ts";
import { parseGitHubRepositoryNameWithOwnerFromRemoteUrl } from "../github/client.ts";
import { gitLine, inventoryGitOptions, projectGit, projectPool, projectWorktreeList } from "./git.ts";
import type { Checkout, DiscoveryResult, DiscoverySource, IndexedClone, RemoteRepoId } from "./types.ts";
import { checkoutCreator, isEmbeddedBarePath } from "./hosts.ts";
import { enclosingCheckout, isBareDirectory, projectPath, resolveGitFileTarget, samePath, within } from "./paths.ts";
export { checkoutCreator } from "./hosts.ts";
export { projectPath, within } from "./paths.ts";

export function projectExcluded(path: string, excluded: readonly string[], roots: readonly string[] = []): boolean {
  return excluded.some(pattern => {
    if (isAbsolute(pattern) || pattern.startsWith("~")) return within(projectPath(pattern), path);
    const glob = new Bun.Glob(pattern);
    return glob.match(path.replaceAll(sep, "/")) || glob.match(basename(path)) || roots.some(root => glob.match(relative(root, path).replaceAll(sep, "/")));
  });
}

export function redactRemoteUrl(value: string): string {
  if (!value.includes("://") && /^[^/]*@[^/:]+:/.test(value)) return value.replace(/^[^/]*@/, "").split(/[?#]/, 1)[0] ?? "";
  try {
    const url = new URL(value);
    url.username = ""; url.password = ""; url.search = ""; url.hash = "";
    return url.toString();
  } catch {
    return value.replace(/^[^/@\s]+@([^:]+:)/, "$1").replace(/\/\/[^/]*@/g, "//").split(/[?#]/, 1)[0] ?? "";
  }
}

export function remoteIdentity(url: string): RemoteRepoId | null {
  const safe = redactRemoteUrl(url);
  const parsed = parseGitHubRepositoryNameWithOwnerFromRemoteUrl(safe.startsWith("ssh://") ? safe.replace("ssh://", "ssh://git@") : /^[^/:]+:/.test(safe) && !safe.includes("://") ? `git@${safe}` : safe);
  if (!parsed) return null;
  const [owner, name] = (typeof parsed === "string" ? parsed : parsed.nameWithOwner).split("/");
  return owner && name ? { host: typeof parsed === "string" ? "github.com" : parsed.host.toLowerCase(), owner, name } : null;
}

const SKIP = new Set([".git", "node_modules", "vendor", ".cache", ".npm", ".bun", "__pycache__", ".next", ".venv", "target", "dist", "build", ".Trash"]);

function checkoutGitDir(path: string, bare: boolean): string {
  if (bare) return path;
  const marker = join(path, ".git");
  if (statSync(marker).isDirectory()) return projectPath(marker);
  const content = readFileSync(marker, "utf8");
  if (!content.startsWith("gitdir: ")) throw new Error("Invalid .git file");
  return projectPath(resolve(path, gitLine(content.slice(8))));
}

function prunableGitDir(path: string, commonDir: string): string {
  const directory = join(commonDir, "worktrees");
  if (existsSync(directory)) for (const entry of readdirSync(directory)) {
    const gitDir = join(directory, entry);
    const pointer = join(gitDir, "gitdir");
    if (existsSync(pointer) && projectPath(dirname(gitLine(readFileSync(pointer, "utf8")))) === path) return gitDir;
  }
  return commonDir;
}

// Git can report the common directory as the main worktree when reached via a
// linked checkout or a separate-git-dir checkout.
export function mainWorktreePath(commonDir: string, tree: { path: string; isBare: boolean }, mainCheckout?: string): string {
  const path = projectPath(tree.path);
  if (!tree.isBare && path === commonDir) {
    if (basename(commonDir) === ".git") return projectPath(dirname(commonDir));
    if (mainCheckout) return mainCheckout;
  }
  return path;
}

export interface DiscoveryOptions {
  config?: GoodGhConfig;
  registered?: string[];
  excluded?: string[];
  known?: IndexedClone[];
  workers?: number;
  scanHostLocations?: boolean;
}

export async function discoverProjects(options: DiscoveryOptions = {}): Promise<DiscoveryResult> {
  const config = options.config ?? getConfig();
  const roots = (config.project_roots ?? []).map(projectPath);
  const excluded = [...config.project_exclude ?? [], ...options.excluded ?? []];
  const registered = new Set((options.registered ?? []).map(projectPath));
  const coverage: DiscoveryResult["coverage"] = { roots, skipped: [], truncated: false };
  const found = new Map<string, Set<DiscoverySource>>();
  const visited = new Set<string>();
  const depthLimit = config.project_scan_depth ?? 4;
  const add = (path: string, source: DiscoverySource) => {
    const sources = found.get(path) ?? new Set<DiscoverySource>();
    sources.add(source); found.set(path, sources);
  };
  function walk(path: string, root: string, depth: number, source: DiscoverySource, allowBare = true): void {
    if (projectExcluded(path, excluded, roots)) return;
    try {
      const canonical = realpathSync.native(path);
      if (!within(root, canonical)) { coverage.skipped.push({ path, reason: "Symlink leaves scan root" }); return; }
      if (projectExcluded(canonical, excluded, roots)) return;
      const visitKey = `${root}\0${canonical}`;
      if (visited.has(visitKey)) { if (lstatSync(path).isSymbolicLink()) coverage.skipped.push({ path, reason: "Symlink loop or duplicate" }); return; }
      const info = statSync(canonical);
      if (!info.isDirectory()) return;
      visited.add(visitKey);
      const entries = readdirSync(canonical, { withFileTypes: true });
      const gitEntry = entries.find(entry => entry.name === ".git");
      if (gitEntry?.isSymbolicLink() && !registered.has(canonical)) {
        coverage.skipped.push({ path: canonical, reason: "Skipped checkout with symlinked .git entry" });
        return;
      }
      const hasGit = gitEntry !== undefined;
      const looksBare = !hasGit && entries.some(entry => entry.name === "HEAD") && entries.some(entry => entry.name === "objects") && entries.some(entry => entry.name === "refs");
      if (looksBare && !registered.has(canonical) && (!allowBare || isEmbeddedBarePath(canonical, config, roots))) {
        coverage.skipped.push({ path: canonical, reason: "Skipped embedded bare repository inside another checkout; register explicitly to include" });
        return;
      }
      const repo = hasGit || looksBare;
      if (repo) {
        add(canonical, registered.has(canonical) ? "registered" : source);
        if (hasGit) {
          for (const host of [".claude", ".cursor"]) {
            const hostPath = join(canonical, host);
            if (!existsSync(hostPath)) continue;
            if (!within(root, realpathSync.native(hostPath))) { coverage.skipped.push({ path: hostPath, reason: "Symlink leaves scan root" }); continue; }
            for (const entry of readdirSync(hostPath)) {
              if (host === ".claude" ? entry === "worktrees" : entry.startsWith("worktrees")) walk(join(hostPath, entry), root, 0, "host-location", false);
            }
          }
        }
        return;
      }
      const children = entries.filter(entry => !SKIP.has(entry.name) && (entry.isDirectory() || entry.isSymbolicLink()));
      if (depth >= depthLimit) { if (children.length) coverage.truncated = true; return; }
      for (const entry of children) walk(join(canonical, entry.name), root, depth + 1, source, allowBare);
    } catch (error) {
      coverage.skipped.push({ path, reason: error instanceof Error && "code" in error ? String(error.code) : "Unreadable directory" });
    }
  }
  for (const root of roots) walk(root, root, 0, "root-scan");
  for (const prefix of options.scanHostLocations === false ? [] : Object.values(config.host_worktree_dirs ?? {})) {
    const root = projectPath(prefix);
    if (existsSync(root)) walk(root, root, 0, "host-location", false);
  }
  for (const path of registered) walk(path, path, 0, "registered");
  for (const clone of options.known ?? []) {
    for (const checkout of clone.checkouts) {
      if (!existsSync(checkout.path) || projectExcluded(checkout.path, excluded, roots)) continue;
      if (lstatSync(checkout.path).isSymbolicLink()) { coverage.skipped.push({ path: checkout.path, reason: "Indexed checkout was replaced by a symlink" }); continue; }
      if (checkout.bare && !registered.has(checkout.path) && isEmbeddedBarePath(checkout.path, config, roots)) {
        coverage.skipped.push({ path: checkout.path, reason: "Skipped embedded bare repository inside another checkout; register explicitly to include" });
        continue;
      }
      const source = clone.sources.includes("ggh-clone") ? "ggh-clone" : "worktree-list";
      if (found.has(checkout.path)) add(checkout.path, source);
      else walk(checkout.path, checkout.path, 0, source);
    }
  }
  const knownPaths = new Map((options.known ?? []).flatMap(clone => clone.checkouts.map(checkout => [checkout.path, { commonDir: clone.commonDir, bare: checkout.bare }] as const)));
  const groups = new Map<string, { path: string; sources: Set<DiscoverySource>; mainCheckout?: string }>();
  await projectPool([...found], async ([path, sources]) => {
    try {
      const known = knownPaths.get(path);
      const gitOptions = registered.has(path) ? { allowBare: true } : undefined;
      let commonDir: string;
      if (known) {
        const gitDir = realpathSync.native(checkoutGitDir(path, known.bare));
        const pointer = join(gitDir, "commondir");
        const current = existsSync(pointer) ? realpathSync.native(resolve(gitDir, gitLine(readFileSync(pointer, "utf8")))) : gitDir;
        commonDir = current === known.commonDir ? current : realpathSync.native(gitLine((await projectGit(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"], undefined, undefined, gitOptions)).stdout));
      } else commonDir = realpathSync.native(gitLine((await projectGit(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"], undefined, undefined, gitOptions)).stdout));
      if (!registered.has(path) && commonDir.replaceAll(sep, "/").includes("/.git/modules/")) return;
      if (!registered.has(path) && isBareDirectory(commonDir) && enclosingCheckout(commonDir, roots) !== null) {
        coverage.skipped.push({ path: commonDir, reason: "Skipped embedded bare repository inside another checkout; register explicitly to include" });
        return;
      }
      const directGitFileTarget = resolveGitFileTarget(path);
      const isDirectMainCheckout = directGitFileTarget !== null && samePath(directGitFileTarget, commonDir);
      const existing = groups.get(commonDir);
      if (existing) {
        for (const source of sources) existing.sources.add(source);
        if (isBareDirectory(existing.path) && !isBareDirectory(path)) existing.path = path;
        if (isDirectMainCheckout && !existing.mainCheckout) existing.mainCheckout = path;
      } else {
        groups.set(commonDir, { path, sources, ...(isDirectMainCheckout ? { mainCheckout: path } : {}) });
      }
    } catch {
      coverage.skipped.push({ path, reason: "Broken checkout: cannot resolve Git common directory" });
    }
  }, options.workers);
  const now = new Date().toISOString();
  const clones = await projectPool([...groups], async ([commonDir, group]): Promise<IndexedClone | null> => {
    try {
      const gitOptions = group.sources.has("registered") ? { allowBare: true } : undefined;
      const [trees, local] = await Promise.all([
        projectWorktreeList(group.path, { ...inventoryGitOptions, timeoutMs: 3000, ...gitOptions }),
        projectGit(group.path, ["config", "--local", "--null", "--list"], undefined, undefined, gitOptions),
      ]);
      const fields = local.stdout.split("\0").map(field => { const n = field.indexOf("\n"); return [field.slice(0, n), field.slice(n + 1)] as const; });
      const created = fields.some(([key, value]) => key === "ggh.created" && value === "true");
      if (created) group.sources.add("ggh-clone");
      const remotes = fields.flatMap(([key, url]) => {
        const name = /^remote\.(.+)\.url$/.exec(key)?.[1];
        return name ? [{ name, url: redactRemoteUrl(url), repo: remoteIdentity(url) }] : [];
      });
      const checkouts: Checkout[] = [];
      for (const [index, tree] of trees.entries()) {
        const path = index === 0 ? mainWorktreePath(commonDir, tree, group.mainCheckout) : projectPath(tree.path);
        if (projectExcluded(path, excluded, roots)) continue;
        let gitDir: string;
        try { gitDir = checkoutGitDir(path, tree.isBare); }
        catch { gitDir = prunableGitDir(path, commonDir); }
        const ownEvidence = (index === 0 || gitDir !== commonDir) && isGghCheckout(gitDir);
        const createdBy = checkoutCreator(path, config, ownEvidence || (index === 0 && gitDir === commonDir && created));
        checkouts.push({
          path, gitDir, branch: tree.branch, head: /^0+$/.test(tree.head) || !tree.head ? null : tree.head,
          bare: tree.isBare, locked: tree.locked ? { reason: tree.lockReason ?? "" } : null,
          prunable: tree.prunable ? { reason: tree.pruneReason ?? "" } : null, createdBy,
          hostClaims: createdBy !== "ggh" && createdBy !== "unknown" ? [{ host: createdBy, evidence: `Worktree path: ${path}` }] : [],
        });
      }
      group.sources.add("worktree-list");
      return { commonDir, displayName: basename(basename(commonDir) === ".git" ? dirname(commonDir) : commonDir), remotes, primary: remotes.find(remote => remote.name === "origin")?.repo ?? remotes.find(remote => remote.repo)?.repo ?? null, checkouts, sources: [...group.sources].sort(), lastSeen: now };
    } catch {
      coverage.skipped.push({ path: group.path, reason: "Cannot read clone metadata" });
      return null;
    }
  }, options.workers);
  coverage.skipped.sort((a, b) => a.path.localeCompare(b.path) || a.reason.localeCompare(b.reason));
  return { clones: clones.filter((clone): clone is IndexedClone => clone !== null && clone.checkouts.length > 0).sort((a, b) => a.commonDir.localeCompare(b.commonDir)), coverage };
}
