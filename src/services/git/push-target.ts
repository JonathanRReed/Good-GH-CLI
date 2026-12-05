import { run } from "../../utils/exec.ts";

/** Read only branch routing keys, never credential or URL configuration. */
export async function branchSettings(cwd: string): Promise<Map<string, string>> {
  const result = await run("git", ["config", "--null", "--get-regexp", "^(branch\\..*\\.(remote|merge|push[Rr]emote|gh-merge-base)|remote\\.push[Dd]efault)$"], { cwd, reject: false });
  if (result.exitCode !== 0 && result.exitCode !== 1) throw new Error(result.stderr || "Cannot read Git branch routing.");
  return new Map(result.stdout.split("\0").filter(Boolean).map(record => {
    const separator = record.indexOf("\n");
    return [record.slice(0, separator), record.slice(separator + 1)];
  }));
}

export class PushUpstreamAliasError extends Error {}

export function assertPushUpstream(branch: string, settings: Map<string, string>): void {
  const remote = settings.get(`branch.${branch}.remote`);
  const upstream = settings.get(`branch.${branch}.merge`);
  if (remote && upstream?.startsWith("refs/heads/") && upstream !== `refs/heads/${branch}`) {
    throw new PushUpstreamAliasError(`Local branch "${branch}" tracks "${remote}/${upstream.slice(11)}". Name the destination explicitly before pushing.`);
  }
}

export function pushTarget(branch: string, remotes: string[], settings: Map<string, string>, explicit: { remote?: string; branch?: string } = {}) {
  if (!explicit.remote && !explicit.branch) assertPushUpstream(branch, settings);
  const remote = explicit.remote || settings.get(`branch.${branch}.pushremote`) || settings.get("remote.pushdefault") || settings.get(`branch.${branch}.remote`) || (remotes.includes("origin") ? "origin" : remotes[0]);
  return remote ? { remote, branch } : null;
}
