import { existsSync } from "node:fs";
import { join } from "node:path";
import { run } from "../utils/exec.ts";
import { getRepoRoot, getRemotes, hasBranch } from "./git/branch.ts";
import { checkoutForReview, worktreeList } from "./git/worktree.ts";
import { markGghCheckout } from "./git/provenance.ts";
import { gh, parseGitHubRepositoryNameWithOwnerFromRemoteUrl, parseRepoFlag } from "./github/client.ts";
import { getReviewThreads } from "./github/review-threads.ts";
import { recordCompletedEffect, setFlags } from "./runtime.ts";
import { reviewChanges, type ReviewSince } from "./review/changes.ts";
import { isReviewSha, markReview, readReviewMark } from "./review/ledger.ts";

export interface ReviewSnapshot {
  pr: { number: number; url: string; host: string; owner: string; repo: string };
  headSha: string;
  baseSha: string;
}

export interface ReviewResult extends ReviewSnapshot {
  schemaVersion: 1;
  checkoutPath: string;
  /** created or updated a checkout, or reused one already at the PR head. */
  checkout?: "created" | "updated" | "reused";
  surface: "editor" | "tuicr" | "delta" | "renderer" | "data";
  since?: ReviewSince;
  marked?: true;
}

export async function resolveReview(number: number, cwd = process.cwd()): Promise<ReviewSnapshot> {
  const { stdout } = await gh(["pr", "view", String(number), "--json", "number,url,headRefOid,baseRefOid"], { cwd });
  const value: unknown = JSON.parse(stdout);
  if (typeof value !== "object" || value === null || !("number" in value) || value.number !== number ||
      !("url" in value) || typeof value.url !== "string" ||
      !("headRefOid" in value) || !isReviewSha(value.headRefOid) ||
      !("baseRefOid" in value) || !isReviewSha(value.baseRefOid)) throw new Error("Invalid PR revision data from GitHub.");
  const url = new URL(value.url);
  const match = /^\/([^/]+)\/([^/]+)\/pull\/([1-9]\d*)\/?$/.exec(url.pathname);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || !match || Number(match[3]) !== number) throw new Error("Invalid PR URL from GitHub.");
  const target = parseRepoFlag(`${url.host}/${match[1]}/${match[2]}`);
  if (!target) throw new Error("Invalid PR repository.");
  const requested = parseRepoFlag();
  if (requested && (requested.host !== target.host || requested.nameWithOwner.toLowerCase() !== target.nameWithOwner.toLowerCase())) throw new Error("PR and repository targets disagree.");
  if (!requested) setFlags({ repo: target.repoArg });
  return { pr: { number, url: value.url, host: target.host, owner: target.owner, repo: target.repo }, headSha: value.headRefOid, baseSha: value.baseRefOid };
}

/** The main clone, so a review run from any linked worktree, including a review checkout, never nests another. */
async function mainCheckout(cwd?: string): Promise<string> {
  const root = await getRepoRoot(cwd);
  const main = (await worktreeList(root).catch(() => []))[0];
  return main && !main.isBare && existsSync(main.path) ? main.path : root;
}

async function fetchReviewRevisions(snapshot: ReviewSnapshot, cwd: string): Promise<void> {
  const { pr, headSha, baseSha } = snapshot;
  let source: string | undefined;
  for (const remote of await getRemotes(cwd)) {
    const urls = await run("git", ["config", "--get-all", `remote.${remote}.url`], { cwd, reject: false });
    const parsed = parseGitHubRepositoryNameWithOwnerFromRemoteUrl(urls.stdout.trim().split("\n")[0] ?? "");
    const identity = typeof parsed === "string" ? `github.com/${parsed}` : parsed ? `${parsed.host}/${parsed.nameWithOwner}` : "";
    if (identity.toLowerCase() === `${pr.host}/${pr.owner}/${pr.repo}`.toLowerCase()) { source = remote; break; }
  }
  if (!source) throw new Error("The PR repository must match a local Git remote. Run review from its clone.");
  // Fetch immutable revisions, without moving a user branch or writing FETCH_HEAD, unless both are already local.
  const present = await Promise.all([headSha, baseSha].map(async sha => (await run("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd, reject: false })).exitCode === 0));
  if (!present.every(Boolean)) {
    await run("git", ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", source, headSha, baseSha], { cwd, env: { GIT_TERMINAL_PROMPT: "0" } });
    recordCompletedEffect("review_objects_fetched");
  }
}

export async function checkoutPullRequestWorktree(number: number): Promise<void> {
  const cwd = await getRepoRoot();
  const branch = `pr-${number}`;
  const path = join(cwd, ".worktrees", branch);
  if (existsSync(path)) throw new Error(`Refusing to replace existing directory '${path}'. Move or remove it before retrying.`);
  if (await hasBranch(branch, cwd)) throw new Error(`Refusing to replace existing branch '${branch}'. Rename it before retrying.`);
  const snapshot = await resolveReview(number, cwd);
  await fetchReviewRevisions(snapshot, cwd);
  await run("git", ["-c", "core.hooksPath=", "worktree", "add", "-b", branch, "--", path, snapshot.headSha], { cwd });
  recordCompletedEffect("review_checkout_created");
  await markGghCheckout(path);
}

export async function prepareReview(input: {
  snapshot: ReviewSnapshot; since?: string; mark?: boolean; cwd?: string;
}): Promise<{ result: ReviewResult; from: string; files: string[] }> {
  const { snapshot, since } = input;
  const at = new Date().toISOString();
  const cwd = await mainCheckout(input.cwd);
  const { pr, headSha, baseSha } = snapshot;
  const key = `${pr.host}/${pr.owner}/${pr.repo}/${pr.number}`;
  const previous = since === "last" ? readReviewMark(key) : undefined;
  if (since === "last" && !previous) throw new Error(`No local review mark for PR #${pr.number}. Review it first, then use --mark.`);
  const fromHead = previous?.reviewedHead ?? since;
  await fetchReviewRevisions(snapshot, cwd);
  if (fromHead && !isReviewSha(fromHead)) throw new Error("--since must be last or a full commit SHA.");
  if (fromHead) {
    const exists = await run("git", ["cat-file", "-e", `${fromHead}^{commit}`], { cwd, reject: false });
    if (exists.exitCode !== 0) throw new Error("Previous review commit is unavailable. Fetch it or start a full review.");
  }
  const mergeBase = (await run("git", ["merge-base", baseSha, headSha], { cwd })).stdout.trim();
  const result: ReviewResult = { schemaVersion: 1, ...snapshot, checkoutPath: join(cwd, ".worktrees", `review-${pr.number}`), surface: "data" };
  if (fromHead) {
    const threads = await getReviewThreads(pr.number, { since: previous?.at });
    if (threads.headSha !== headSha || threads.baseSha !== baseSha) throw new Error("PR changed while reading review threads. Run review again.");
    if (!threads.pagination.complete) throw new Error("Review thread pagination is incomplete. Narrow the review before marking it.");
    result.since = await reviewChanges({ cwd, fromHead, headSha, mergeBase, mark: previous, threads });
  }
  const from = fromHead ?? mergeBase;
  const files = result.since?.files ?? (await run("git", ["diff", "--no-ext-diff", "--no-textconv", "--name-only", "-z", from, headSha, "--"], { cwd })).stdout.split("\0").filter(Boolean);
  const { checkout } = await checkoutForReview(headSha, result.checkoutPath, { cwd, detached: true, reuse: true });
  if (checkout) result.checkout = checkout;
  if (input.mark) {
    // Keep marked commits reachable even after a force push and Git garbage collection.
    await run("git", ["update-ref", `refs/ggh/reviews/${pr.number}/${headSha}`, headSha], { cwd });
    recordCompletedEffect("review_refs_updated");
    await run("git", ["update-ref", `refs/ggh/reviews/${pr.number}/${mergeBase}`, mergeBase], { cwd });
    markReview(key, { reviewedHead: headSha, reviewedBase: baseSha, mergeBase, at, scope: "inspected" });
    recordCompletedEffect("review_ledger_marked");
    result.marked = true;
  }
  return { result, from, files };
}
