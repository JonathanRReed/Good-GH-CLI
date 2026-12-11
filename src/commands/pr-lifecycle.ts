import type { Command } from "commander";
import { getFlags, recordUncertainEffect } from "../services/runtime.ts";
import {
  commentOnPullRequest,
  describeAttachmentPlan,
  editPullRequest,
  findNativeStack,
  getActivePullRequest,
  getCurrentRepositoryNameWithOwner,
  getPullRequestUrl,
  GitHubError,
  mergePullRequest,
  mergeStackedPullRequest,
  parsePullRequestUrl,
  parseRepoFlag,
  readAttachmentBodyFile,
  prepareAttachmentPlan,
  setPullRequestState,
  stackMergeSet,
  viewPullRequest,
  type MergeOptions,
  type NativeStack,
} from "../services/github.ts";
import { dryRun } from "../utils/flags.ts";
import { parsePositiveSafeInteger } from "../utils/numeric-target.ts";
import {
  confirmOrAbort,  jsonOut,
  fail,
  failFromGitHub,
  header,
  p,
  pc,
  promptInput,
  selectMenu,
} from "../utils/ui.ts";

async function resolvePrNumber(arg?: string): Promise<number | null> {
  if (arg !== undefined) {
    const parsed = parsePositiveSafeInteger(arg);
    if (parsed === null) {
      fail(`Invalid PR number: ${arg}`);
      return null;
    }
    return parsed;
  }
  const active = await getActivePullRequest();
  if (!active) {
    fail("No PR found for the current branch. Pass a number, or run `ggh pr create`.", { code: "not_found" });
    return null;
  }
  return active.number;
}

function stateColor(state: string): string {
  const upper = state.toUpperCase();
  if (upper === "OPEN") return pc.green(state);
  if (upper === "MERGED") return pc.magenta(state);
  return pc.dim(state);
}

async function repoForUrl(): Promise<string | null> {
  const parsed = parseRepoFlag();
  if (parsed) return parsed.nameWithOwner;
  try {
    return await getCurrentRepositoryNameWithOwner();
  } catch {
    return null;
  }
}

function reportUnknownMerge(number: number, requestId?: string): void {
  recordUncertainEffect("merge_pull_request");
  const request = requestId ? ` (request ${requestId})` : "";
  fail(`GitHub did not confirm the merge of PR #${number}${request}. Check the PR before retrying.`, { code: "outcome_uncertain" });
}

export function registerPrLifecycleCommands(pr: Command): void {
  pr.command("view [prNumber]")
    .description("Show a Pull Request: state, review decision, size, and body")
    .action(async (prNumber?: string) => {
      let num: number | undefined;
      if (prNumber !== undefined) {
        const parsed = parsePositiveSafeInteger(prNumber);
        if (parsed === null) {
          fail(`Invalid PR number: ${prNumber}`);
          return;
        }
        num = parsed;
      }
      let detail;
      try {
        detail = await viewPullRequest(num ?? undefined);
      } catch (err) {
        failFromGitHub(err);
        return;
      }
      if (!detail) {
        fail(num === undefined ? "No PR found for the current branch. Pass a number, or run `ggh pr create`." : `PR #${num} not found.`, { code: "not_found" });
        return;
      }

      if (jsonOut(detail)) return;

      header(`Pull Request #${detail.number}`);
      p.log.step(pc.bold(detail.title));
      p.log.message(`  State:    ${stateColor(detail.state)}${detail.isDraft ? pc.dim(" (draft)") : ""}`);
      p.log.message(`  Author:   ${pc.cyan(detail.author?.login ?? "unknown")}`);
      p.log.message(`  Branches: ${pc.cyan(detail.headRefName)} → ${pc.cyan(detail.baseRefName)}`);
      p.log.message(
        `  Size:     ${pc.green("+" + detail.additions)} ${pc.red("-" + detail.deletions)} across ${detail.changedFiles} file(s)`,
      );
      p.log.message(`  Review:   ${detail.reviewDecision ? pc.bold(detail.reviewDecision) : pc.dim("none yet")}`);
      p.log.message(`  Mergeable:${detail.mergeable === "MERGEABLE" ? pc.green(" yes") : pc.yellow(" " + detail.mergeable.toLowerCase())}`);
      if (detail.labels?.length) {
        p.log.message(`  Labels:   ${detail.labels.map((l) => pc.cyan(l.name)).join(", ")}`);
      }
      const bodyTrimmed = detail.body?.trim();
      if (bodyTrimmed) {
        p.note(bodyTrimmed.slice(0, 2000), "Description");
      }
      p.outro(pc.dim(detail.url));
    });

  pr.command("merge [prNumber]")
    .description("Merge a Pull Request and clean up the branch")
    .option("-s, --squash", "Squash and merge")
    .option("-r, --rebase", "Rebase and merge")
    .option("-m, --merge", "Create a merge commit")
    .option("--match-head-commit <sha>", "Require this reviewed head SHA instead of the preflight head")
    .option("--auto", "Merge automatically once required checks pass")
    .option("--delete-branch", "Delete the head branch after merging", true)
    .option("--no-delete-branch", "Keep the head branch after merging")
    .option("-y, --yes", "Skip the confirmation prompt")
    .action(async (prNumber?: string, options?: {
      squash?: boolean; rebase?: boolean; merge?: boolean; auto?: boolean;
      deleteBranch?: boolean; yes?: boolean; matchHeadCommit?: string;
    }) => {
      header("Merge Pull Request");
      const num = await resolvePrNumber(prNumber);
      if (num === null) return;

      let detail;
      try {
        detail = await viewPullRequest(num);
      } catch (err) {
        failFromGitHub(err);
        return;
      }
      if (detail) {
        p.log.step(`#${detail.number} ${pc.bold(detail.title)}`);
        p.log.message(`  ${pc.cyan(detail.headRefName)} → ${pc.cyan(detail.baseRefName)} · ${stateColor(detail.state)}`);
        if (detail.state.toUpperCase() !== "OPEN") {
          fail(`Pull Request #${num} is ${detail.state.toLowerCase()}, not open.`);
          return;
        }
      }

      const matchHeadCommit = options?.matchHeadCommit ?? detail?.headRefOid;
      if (!matchHeadCommit) {
        fail("Could not read the PR head SHA. Refresh the PR or pass --match-head-commit <sha>.");
        return;
      }

      // A stacked merge lands every unmerged PR below this one, so show the whole set first.
      const target = detail?.url ? parsePullRequestUrl(detail.url) : null;
      let stack: NativeStack | null = null;
      if (target) {
        try {
          stack = await findNativeStack(target);
        } catch (err) {
          // GitHub refuses single-PR merges of stacked PRs, so this fallback cannot widen the merge.
          if (!(err instanceof GitHubError && err.kind === "not_found")) {
            p.log.warn(`Could not check GitHub stack membership (${err instanceof Error ? err.message : String(err)}). Merging as a single PR.`);
          }
        }
      }
      const fullSha = (value: string): boolean => /^[a-f0-9]{40}$/i.test(value);
      const mergeSet = stack ? stackMergeSet(stack, num) : [];
      if (stack && target) {
        if (options?.auto) {
          fail(`#${num} is in GitHub stack #${stack.number}. ggh cannot enable auto-merge on a stacked PR; merge it once checks pass.`);
          return;
        }
        const targetMember = mergeSet.find((pr) => pr.number === num);
        if (!targetMember || !mergeSet.every((pr) => fullSha(pr.headSha))) {
          fail(`GitHub stack #${stack.number} is missing pinned head SHAs for #${num} or PRs below it. Refresh the stack and retry.`);
          return;
        }
        if (targetMember.headSha.toLowerCase() !== matchHeadCommit.toLowerCase()) {
          fail(`PR #${num} head SHA in stack #${stack.number} (${targetMember.headSha.slice(0, 12)}) does not match ${matchHeadCommit.slice(0, 12)}. Review the stack and retry.`);
          return;
        }
        const below = mergeSet.filter((pr) => pr.number !== num);
        p.log.warn(below.length
          ? `#${num} is in GitHub stack #${stack.number}. Merging it also merges ${below.map((pr) => `#${pr.number}`).join(", ")} in one atomic step:`
          : `#${num} is in GitHub stack #${stack.number}; every PR below it is already merged.`);
        if (below.length) {
          p.log.info(`GitHub's async merge API atomically pins only #${num}'s head SHA; ggh rechecks lower PR heads immediately before merging.`);
        }
        for (const pr of mergeSet) p.log.message(`  #${pr.number} ${pc.cyan(pr.headRef)} ${pc.dim(pr.headSha.slice(0, 12))}`);
      }

      let method: MergeOptions["method"] | null = options?.squash
        ? "squash"
        : options?.rebase
          ? "rebase"
          : options?.merge
            ? "merge"
            : null;

      if (!method) {
        method = (await selectMenu<MergeOptions["method"]>({
          message: "How should this Pull Request be merged?",
          options: [
            { value: "squash", label: "Squash and merge", hint: "one commit on the base branch" },
            { value: "merge", label: "Create a merge commit", hint: "keeps every commit" },
            { value: "rebase", label: "Rebase and merge", hint: "replays commits, no merge commit" },
          ],
          initialValue: "squash",
        })) as MergeOptions["method"] | null;
        if (!method) {
          p.cancel("Merge cancelled.");
          return;
        }
      }

      const verb = method === "squash" ? "Squash" : method === "rebase" ? "Rebase" : "Merge";
      const stackSummary = stack
        ? { number: stack.number, pullRequests: mergeSet.map((pr) => ({ number: pr.number, headRef: pr.headRef, headSha: pr.headSha })) }
        : undefined;
      if (stack && target) {
        if (dryRun(`${method}-merge ${mergeSet.map((pr) => `#${pr.number}`).join(", ")} from GitHub stack #${stack.number}`)) {
          jsonOut({ status: "planned", number: num, action: "merge", method, stack: stackSummary });
          return;
        }
        if (!(await confirmOrAbort(`${verb} ${mergeSet.length} Pull Request(s) from stack #${stack.number}, up to #${num}?`, { assumeYes: options?.yes, cancelText: "Merge cancelled." }))) return;

        // GitHub pins only the target's head; recheck the PRs below it after confirmation.
        let fresh: NativeStack | null;
        try { fresh = await findNativeStack(target); } catch (err) { failFromGitHub(err); return; }
        const freshSet = fresh ? stackMergeSet(fresh, num) : [];
        const identity = (set: typeof mergeSet) => set.map((pr) => `${pr.number}:${pr.headSha.toLowerCase()}`).join(",");
        if (
          !fresh ||
          !fresh.open ||
          fresh.number !== stack.number ||
          freshSet.length === 0 ||
          !freshSet.every((pr) => fullSha(pr.headSha)) ||
          identity(freshSet) !== identity(mergeSet)
        ) {
          fail(`GitHub stack #${stack.number} changed after the preview. Nothing was merged. Review the stack and retry.`);
          return;
        }

        const s = p.spinner();
        s.start(`Merging stack #${stack.number} up to #${num}...`);
        try {
          const result = await mergeStackedPullRequest(target, { method, matchHeadCommit });
          s.stop(`Stack #${stack.number} up to #${num}: ${result.outcome}.`);
          if (result.outcome === "unknown") reportUnknownMerge(num, result.mergeRequestId);
          const cleanup = "Branch cleanup is skipped for stacked merges. Run ggh sync to prune merged branches.";
          if (options?.deleteBranch !== false && result.outcome === "merged") p.log.info(cleanup);
          if (jsonOut({ number: num, action: "merge", url: detail?.url, ...result, stack: stackSummary, ...(options?.deleteBranch !== false ? { cleanupSkipped: cleanup } : {}) })) return;
          if (result.outcome !== "unknown") p.outro("Done.");
        } catch (err) {
          s.stop(pc.red("Merge failed."));
          failFromGitHub(err);
        }
        return;
      }

      if (dryRun(
        `${method}-merge #${num}` +
          (options?.deleteBranch === false ? "" : " and delete the head branch"),
      )) return;

      if (!(await confirmOrAbort(`${verb} Pull Request #${num}?`, { assumeYes: options?.yes, cancelText: "Merge cancelled." }))) return;

      const s = p.spinner();
      s.start(`Merging #${num}...`);
      try {
        const result = await mergePullRequest(num, {
          method,
          matchHeadCommit,
          deleteBranch: options?.deleteBranch !== false,
          auto: options?.auto,
        });
        s.stop(`Pull Request #${num}: ${result.outcome}.`);
        if (result.outcome === "unknown") reportUnknownMerge(num);
        if (result.cleanupError) p.log.warn(result.cleanupError);
        const repo = getFlags().json ? await repoForUrl() : null;
        const url = detail?.url ?? (repo ? getPullRequestUrl(repo, num) : undefined);
        if (jsonOut({ number: num, action: "merge", url, ...result })) return;
        if (result.outcome !== "unknown") p.outro("Done.");
      } catch (err) {
        s.stop(pc.red("Merge failed."));
        failFromGitHub(err);
      }
    });

  for (const [name, description, verb] of [
    ["ready", "Mark a draft Pull Request as ready for review", "mark as ready"],
    ["close", "Close a Pull Request without merging", "close"],
    ["reopen", "Reopen a closed Pull Request", "reopen"],
  ] as const) {
    pr.command(`${name} [prNumber]`)
      .description(description)
      .option("-y, --yes", "Skip the confirmation prompt")
      .action(async (prNumber?: string, options?: { yes?: boolean }) => {
        header(`${name.charAt(0).toUpperCase()}${name.slice(1)} Pull Request`);
        const num = await resolvePrNumber(prNumber);
        if (num === null) return;

        if (dryRun(`${verb} #${num}`)) return;

        if (!(await confirmOrAbort(`${verb.charAt(0).toUpperCase()}${verb.slice(1)} Pull Request #${num}?`, { assumeYes: options?.yes }))) return;

        const s = p.spinner();
        s.start(`${name} #${num}...`);
        try {
          const output = await setPullRequestState(name, num);
          s.stop(pc.green(`Pull Request #${num} ${name === "ready" ? "is ready for review" : name + "d"}.`));
          if (output) p.log.message(pc.dim(output));
                      const repo = getFlags().json ? await repoForUrl() : null;
            if (jsonOut({ number: num, action: name, url: repo ? getPullRequestUrl(repo, num) : output })) return;
          p.outro("Done.");
        } catch (err) {
          s.stop(pc.red("Failed."));
          failFromGitHub(err);
        }
      });
  }

  pr.command("comment [prNumber]")
    .description("Add a comment to a Pull Request")
    .option("-b, --body <body>", "Comment body")
    .option("--body-file <path>", "Read comment body from a file")
    .option("--attach <path>", "Attach images up to 10 MiB or videos up to 100 MiB; GitHub may impose lower limits (repeatable)", (path: string, previous: string[]) => [...previous, path], [])
    .action(async (prNumber?: string, options?: { body?: string; bodyFile?: string; attach?: string[] }) => {
      header("Comment on Pull Request");
      const num = await resolvePrNumber(prNumber);
      if (num === null) return;

      if (options?.body !== undefined && options.bodyFile) {
        fail("Pass either --body or --body-file, not both.");
        return;
      }
      let body = options?.body;
      try {
        if (options?.bodyFile) body = readAttachmentBodyFile(options.bodyFile);
      } catch (err) {
        fail(err instanceof Error ? err.message : String(err));
        return;
      }
      if (!body) {
        const typed = await promptInput({
          message: "Comment:",
          validate: (v) => (!v || !v.trim() ? "Comment cannot be empty" : undefined),
        });
        if (!typed) {
          p.cancel("Cancelled.");
          return;
        }
        body = typed;
      }

      let attachmentPlan: Awaited<ReturnType<typeof prepareAttachmentPlan>>;
      try {
        attachmentPlan = await prepareAttachmentPlan({ attachments: options?.attach, operation: "pr-comment", recipient: `pr:${num}`, visibility: "unknown" });
      } catch (err) {
        fail(err instanceof Error ? err.message : String(err));
        return;
      }

      if (dryRun(`comment on #${num}${describeAttachmentPlan(attachmentPlan)}`)) return;

      try {
        const url = await commentOnPullRequest(num, body, process.cwd(), { attachments: options?.attach });
        p.log.success(pc.green("Comment posted."));
        if (url) p.log.message(pc.dim(url));
        if (jsonOut({ number: num, action: "comment", url })) return;
        p.outro("Done.");
      } catch (err) {
        failFromGitHub(err);
      }
    });

  pr.command("edit [prNumber]")
    .description("Edit a Pull Request title, body, or base branch")
    .option("-t, --title <title>", "New title")
    .option("-b, --body <body>", "New body")
    .option("--body-file <path>", "Read new body from a file")
    .option("--attach <path>", "Attach images up to 10 MiB or videos up to 100 MiB; GitHub may impose lower limits (repeatable)", (path: string, previous: string[]) => [...previous, path], [])
    .option("--base <branch>", "Retarget onto a different base branch")
    .option("--add-label <label...>", "Add labels")
    .action(async (prNumber?: string, options?: {
      title?: string; body?: string; bodyFile?: string; base?: string; addLabel?: string[]; attach?: string[];
    }) => {
      header("Edit Pull Request");
      const num = await resolvePrNumber(prNumber);
      if (num === null) return;

      if (options?.body !== undefined && options.bodyFile) {
        fail("Pass either --body or --body-file, not both.");
        return;
      }
      if (!options?.title && !options?.body && !options?.bodyFile && !options?.base && !options?.addLabel?.length && !options?.attach?.length) {
        fail("Nothing to change. Pass --title, --body, --base, or --add-label.");
        return;
      }

      const fields = { ...options };
      try {
        if (options?.bodyFile) fields.body = readAttachmentBodyFile(options.bodyFile);
      } catch (err) {
        fail(err instanceof Error ? err.message : String(err));
        return;
      }

      let attachmentPlan: Awaited<ReturnType<typeof prepareAttachmentPlan>>;
      try {
        attachmentPlan = await prepareAttachmentPlan({ attachments: options?.attach, operation: "pr-edit", recipient: `pr:${num}`, visibility: "unknown" });
      } catch (err) {
        fail(err instanceof Error ? err.message : String(err));
        return;
      }

      if (dryRun(`edit #${num}${describeAttachmentPlan(attachmentPlan)}`)) return;

      try {
        await editPullRequest(num, { ...fields, attachments: options?.attach });
        p.log.success(pc.green(`Pull Request #${num} updated.`));
                  const repo = getFlags().json ? await repoForUrl() : null;
          if (jsonOut({ number: num, action: "edit", url: repo ? getPullRequestUrl(repo, num) : undefined })) return;
        p.outro("Done.");
      } catch (err) {
        failFromGitHub(err);
      }
    });
}
