import { sep } from "node:path";
import { getConfig, type GoodGhConfig } from "../config.ts";
import { enclosingCheckout, gitFileResolvesToCommonDir, isBareDirectory, projectPath, samePath, within } from "./paths.ts";
import type { CheckoutCreator, Clone, HostClaim, IndexedClone } from "./types.ts";

const HOSTS = ["t3", "codex", "cursor", "claude"] as const;

export function checkoutHost(path: string, config: GoodGhConfig): HostClaim["host"] | null {
  const canonical = projectPath(path);
  for (const host of HOSTS) {
    const prefix = config.host_worktree_dirs?.[host];
    if (prefix && within(projectPath(prefix), canonical)) return host;
  }
  const portable = canonical.replaceAll(sep, "/");
  for (const host of HOSTS) {
    const pattern = host === "cursor" ? /\/\.cursor\/worktrees[^/]*(?:\/|$)/ : new RegExp(`/\\.${host}/worktrees(?:/|$)`);
    if (pattern.test(portable)) return host;
  }
  return null;
}

export function checkoutCreator(path: string, config: GoodGhConfig, created: boolean): CheckoutCreator {
  return checkoutHost(path, config) ?? (created ? "ggh" : "unknown");
}

export function isBareClone(clone: Clone): boolean {
  return (clone.checkouts.length > 0 && clone.checkouts.every(checkout => checkout.bare)) || isBareDirectory(clone.commonDir);
}

export function isEmbeddedBarePath(path: string, config?: GoodGhConfig, roots?: readonly string[]): boolean {
  const canonical = projectPath(path);
  if (!isBareDirectory(canonical)) return false;
  const effectiveConfig = config ?? getConfig();
  if (checkoutHost(canonical, effectiveConfig) !== null) return true;
  return enclosingCheckout(canonical, roots ?? effectiveConfig.project_roots ?? []) !== null;
}

export function isUntrustedEmbeddedBareClone(
  clone: Clone | IndexedClone,
  registered: readonly string[] = [],
  config?: GoodGhConfig,
): boolean {
  if (!isBareClone(clone)) return false;
  const commonDir = projectPath(clone.commonDir);
  if ("sources" in clone && clone.sources.includes("registered")) return false;
  if (registered.some(item => samePath(item, commonDir) || clone.checkouts.some(checkout => samePath(item, checkout.path)))) return false;
  const effectiveConfig = config ?? getConfig();
  const roots = effectiveConfig.project_roots ?? [];
  if (enclosingCheckout(commonDir, roots) !== null) return true;
  if (clone.checkouts.some(checkout => checkout.bare && checkoutHost(checkout.path, effectiveConfig) !== null)) return true;
  if (checkoutHost(commonDir, effectiveConfig) !== null) {
    const backedByGitFile = clone.checkouts.some(checkout => !checkout.bare && gitFileResolvesToCommonDir(checkout.path, commonDir));
    if (!backedByGitFile) return true;
  }
  return false;
}
