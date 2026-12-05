import type { Command } from "commander";
import { getFlags, recordCompletedEffect, recordUncertainEffect, setCommandMutates } from "../services/runtime.ts";
import {
  filterReviewComments,
  getActivePullRequest,
  getPullRequestDiff,
  readAttachmentBodyFile,
  submitPullRequestReview,
  viewPullRequest,
  type ReviewComment,
} from "../services/github.ts";
import { classifyGitHubError, classifyGitHubMutationError, ghApi, parseRepoFlag } from "../services/github/client.ts";
import { responseValidators } from "../services/github/response.ts";
import {
  generateReviewWithFallback,
  type AIAttempt,
  type AIAttemptFailure,
  type ReviewFinding,
} from "../services/ai/index.ts";
import { sanitizeDiffForAI } from "../utils/diff.ts";
import { dryRun } from "../utils/flags.ts";
import { applyPatch } from "../services/git.ts";
import { parsePositiveSafeInteger } from "../utils/numeric-target.ts";
import {
  confirmOrAbort, jsonOut,
  fail,
  failFromGitHub,
  formatAIFallback,
  header,
  multiSelectMenu,
  p,
  pc,
  reportAIFailure,
  selectMenu,
} from "../utils/ui.ts";

/** Lines the diff actually adds, so a finding can never be anchored somewhere GitHub will reject. */
function addedLinesByFile(diff: string): Map<string, Set<number>> {
  const map = new Map<string, Set<number>>();
  let file = "";
  let newLine = 0;

  for (const line of diff.split("\n")) {
    const fileMatch = line.match(/^\+\+\+ b\/(.+)$/);
    if (fileMatch) {
      const matchedFile = fileMatch.at(1);
      if (matchedFile === undefined) continue;
      file = matchedFile;
      if (!map.has(file)) map.set(file, new Set());
      continue;
    }
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      const hunkStart = hunk.at(1);
      if (hunkStart === undefined) continue;
      newLine = Number.parseInt(hunkStart, 10);
      continue;
    }
    if (!file) continue;
    if (line.startsWith("+")) {
      map.get(file)?.add(newLine);
      newLine++;
    } else if (!line.startsWith("-") && !line.startsWith("\\")) {
      newLine++;
    }
  }
  return map;
}

const SEVERITY_ORDER = { blocker: 0, concern: 1, nit: 2 } as const;

function severityTag(severity: ReviewFinding["severity"]): string {
  if (severity === "blocker") return pc.red("blocker");
  if (severity === "concern") return pc.yellow("concern");
  return pc.dim("nit");
}

type ReviewEvent = "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
interface PrReviewOptions {
  guidance?: string; approve?: boolean; requestChanges?: boolean; comment?: boolean;
  local?: boolean; fix?: boolean; yes?: boolean;
  body?: string; bodyFile?: string; matchHeadCommit?: string;
}

const COMMIT_SHA = /^[a-f0-9]{40}$/i;
const REVIEW_STATES = { APPROVE: "APPROVED", REQUEST_CHANGES: "CHANGES_REQUESTED", COMMENT: "COMMENTED" } as const;
const { object, integer, string } = responseValidators({ label: "pull request review", source: " from GitHub" });

async function postManualReview(number: number | undefined, options: PrReviewOptions): Promise<void> {
  setCommandMutates(false);
  const verdicts: ReviewEvent[] = [];
  if (options.approve) verdicts.push("APPROVE");
  if (options.requestChanges) verdicts.push("REQUEST_CHANGES");
  if (options.comment) verdicts.push("COMMENT");
  const event = verdicts[0];
  if (!event || verdicts.length !== 1 || number === undefined) {
    fail("Pass a PR number and exactly one of --approve, --request-changes, or --comment.", { code: "invalid_arguments" }); return;
  }
  if (options.local || options.fix || options.guidance !== undefined || (options.body === undefined) === (options.bodyFile === undefined)) {
    fail("Pass exactly one of --body or --body-file for a manual review. Omit --local, --fix, and --guidance.", { code: "invalid_arguments" }); return;
  }
  const expectedHead = options.matchHeadCommit?.toLowerCase();
  if (expectedHead !== undefined && !COMMIT_SHA.test(expectedHead)) {
    fail("--match-head-commit requires a full 40-character commit SHA.", { code: "invalid_arguments" }); return;
  }
  let body: string | undefined;
  try { body = options.bodyFile === undefined ? options.body : readAttachmentBodyFile(options.bodyFile); }
  catch (error) { fail(String(error), { code: "invalid_arguments" }); return; }
  if (!body?.trim()) { fail("The review body is empty.", { code: "invalid_arguments" }); return; }
  const repo = getFlags().repo ?? process.env.GH_REPO;
  const target = `${event} on PR #${number}${repo ? ` in ${repo}` : ""}${expectedHead ? ` at ${expectedHead}` : ""}`;
  if (dryRun(`post ${target} with body ${JSON.stringify(body)}`)) {
    jsonOut({ status: "planned", number, event, body, matchHeadCommit: expectedHead, repo }); return;
  }
  if (!(await confirmOrAbort(`Post ${target}?`, { assumeYes: options.yes, initialValue: false }))) return;

  const effect = `pr_review_posted:${number}`;
  let posting = false;
  try {
    const pr = await viewPullRequest(number);
    if (!pr) { fail(`PR #${number} was not found.`, { code: "not_found" }); return; }
    const headSha = string(pr.headRefOid).toLowerCase();
    if (pr.number !== number || !COMMIT_SHA.test(headSha)) throw new Error("GitHub returned an invalid PR number or head SHA.");
    if (expectedHead !== undefined && expectedHead !== headSha) {
      fail(`PR #${number} head moved from ${expectedHead} to ${headSha}. Review the new head before posting.`, { code: "precondition_failed" }); return;
    }
    const prUrl = new URL(string(pr.url));
    const suffix = `/pull/${number}`;
    if (!prUrl.pathname.endsWith(suffix)) throw new Error("GitHub returned an invalid pull request URL.");
    const targetRepo = parseRepoFlag(`${prUrl.host}${prUrl.pathname.slice(0, -suffix.length)}`);
    if (!targetRepo) throw new Error("Could not determine the repository for this review.");

    posting = true;
    setCommandMutates(true);
    const { stdout } = await ghApi(["--method", "POST", `repos/${targetRepo.nameWithOwner}/pulls/${number}/reviews`, "--input", "-", "--hostname", targetRepo.host], {
      input: JSON.stringify({ event, body, commit_id: headSha }),
    });
    const review = object(JSON.parse(stdout));
    const reviewId = integer(review.id);
    const url = string(review.html_url);
    if (review.state !== REVIEW_STATES[event] || review.commit_id !== headSha || reviewId === 0 || !url) {
      throw new Error("GitHub did not confirm the verdict at the requested commit.");
    }
    recordCompletedEffect(effect);
    if (!jsonOut({ number, event, headSha, reviewId, url })) p.log.success(`Posted ${event} on PR #${number}: ${url}`);
  } catch (error) {
    const failure = posting ? classifyGitHubMutationError(error, "pull request review") : classifyGitHubError(error, "pull request review");
    if (posting && (failure.kind === "unknown" || failure.kind === "network")) {
      recordUncertainEffect(effect);
      fail(`${failure.message} Check the PR before retrying.`, { code: "outcome_uncertain" });
    } else {
      setCommandMutates(false);
      failFromGitHub(failure);
    }
  }
}

export function registerPrReviewCommand(pr: Command): void {
  pr.command("review [prNumber]")
    .description("Review a pull request with AI or post your own verdict")
    .option("-g, --guidance <text>", "Steer the review, e.g. 'focus on error handling'")
    .option("--approve", "Submit as an approval")
    .option("--request-changes", "Submit as a change request")
    .option("--comment", "Submit as comments only (default)")
    .option("--body <text>", "Post a manual verdict with this review body")
    .option("--body-file <path>", "Read a manual review body from a file or - for stdin")
    .option("--match-head-commit <sha>", "Require this PR head for a manual verdict")
    .option("--local", "Print the review without posting anything")
    .option("--fix", "Generate and offer to apply AI-suggested fixes for each finding")
    .option("-y, --yes", "Confirm posting a manual verdict or all AI findings")
    .action(async (prNumber: string | undefined, options: PrReviewOptions) => {
      let num: number | undefined;
      if (prNumber !== undefined) {
        const parsed = parsePositiveSafeInteger(prNumber);
        if (parsed === null) {
          fail(`Invalid PR number: ${prNumber}`, { code: "invalid_arguments" });
          return;
        }
        num = parsed;
      }
      if (options.body !== undefined || options.bodyFile !== undefined || options.matchHeadCommit !== undefined) {
        await postManualReview(num, options);
        return;
      }
      if (getFlags().aiDisabled) {
        const message = "AI is disabled. Pass --ai or supply a manual review body.";
        if (getFlags().dryRun) fail(message, { code: "invalid_arguments" });
        else p.log.info(pc.dim(message));
        return;
      }
      const target = num === undefined ? "the current branch's pull request" : `PR #${num}`;
      if (dryRun(`generate AI findings for ${target}`)) return;

      header("AI Pull Request Review");
      if (num === undefined) {
        const active = await getActivePullRequest();
        if (!active) {
          fail("No PR found for the current branch. Pass a number.");
          return;
        }
        num = active.number;
      }

      // The title only labels the review; the diff read decides whether it can run.
      const [detail, rawDiff] = await Promise.all([viewPullRequest(num).catch(() => null), getPullRequestDiff(num)]);
      if (!rawDiff.trim()) {
        fail(`Pull Request #${num} has no diff to review.`);
        return;
      }

      const title = detail?.title ?? `Pull Request #${num}`;
      p.log.step(`#${num} ${pc.bold(title)}`);

      const s = p.spinner();
      s.start("Reading the diff...");
      let review;
      try {
        const run = await generateReviewWithFallback(
          { title, diff: sanitizeDiffForAI(rawDiff).diff, guidance: options?.guidance },
          undefined,
          (failure: AIAttemptFailure, next?: AIAttempt) => s.message(formatAIFallback(failure, next)),
        );
        review = run.result;
        s.stop(`Reviewed by ${pc.bold(run.providerName)} [${pc.cyan(run.model)}].`);
      } catch (err) {
        s.stop(pc.red("Review failed."));
        reportAIFailure(err, "Could not generate a review:");
        return;
      }

      // Only keep findings anchored to a line the diff actually adds.
      const valid = addedLinesByFile(rawDiff);
      const anchored: ReviewFinding[] = [];
      const unanchored: ReviewFinding[] = [];
      for (const finding of review.findings) {
        if (valid.get(finding.path)?.has(finding.line)) anchored.push(finding);
        else unanchored.push(finding);
      }
      anchored.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);

      if (jsonOut({ number: num, summary: review.summary, findings: anchored, unanchored })) return;

      if (review.summary) p.note(review.summary, "Summary");

      if (anchored.length === 0 && unanchored.length === 0) {
        p.log.success(pc.green("No issues found."));
        p.outro("Nothing to post.");
        return;
      }

      p.log.step(`${anchored.length} finding(s) anchored to changed lines:`);
      for (const [i, f] of anchored.entries()) {
        p.log.message(`  ${pc.dim(String(i + 1).padStart(2))} ${severityTag(f.severity)} ${pc.cyan(`${f.path}:${f.line}`)}`);
        p.log.message(`     ${f.body}`);
      }
      if (unanchored.length > 0) {
        p.log.warn(
          `${unanchored.length} finding(s) pointed at lines this diff does not add and were dropped rather than mis-anchored.`,
        );
      }

      // --fix: show AI-suggested patches and let the user apply selected ones.
      if (options?.fix) {
        const fixable = anchored.filter((f) => f.suggestedFix);
        if (fixable.length === 0) {
          p.log.info(pc.dim("No AI-suggested fixes were generated for these findings."));
        } else {
          p.log.step(`${fixable.length} finding(s) have suggested fixes:`);
          for (const [i, f] of fixable.entries()) {
            p.log.message(`  ${pc.dim(String(i + 1).padStart(2))} ${severityTag(f.severity)} ${pc.cyan(`${f.path}:${f.line}`)}`);
            p.log.message(`     ${f.body}`);
            if (f.suggestedFix) {
              p.note(f.suggestedFix, `Suggested fix ${i + 1}`);
            }
          }

          const applyPicks = await multiSelectMenu<number>({
            message: "Apply which suggested fixes?",
            options: fixable.map((f, i) => ({
              value: i,
              label: `${f.path}:${f.line}`,
              hint: `${f.severity} · ${f.body.slice(0, 60)}`,
            })),
            initialValues: fixable.map((_, i) => i),
            pageSize: 10,
          });
          if (applyPicks === null) {
            p.log.info(pc.dim("No fixes applied."));
          } else if (applyPicks.length > 0) {
            const combinedPatch = applyPicks.map((i) => fixable.at(i)?.suggestedFix ?? "").join("\n");
            const applySpinner = p.spinner();
            applySpinner.start(`Applying ${applyPicks.length} fix(es)...`);
            try {
              await applyPatch(combinedPatch);
              applySpinner.stop(pc.green(`Applied ${applyPicks.length} fix(es) to the working tree.`));
              p.log.info(pc.dim("Review the changes with `git diff`, then `ggh c -a` to commit."));
            } catch (err) {
              applySpinner.stop(pc.red("Failed to apply one or more patches."));
              fail(String(err));
            }
          }
        }
      }

      if (options?.local) {
        p.outro(pc.dim("--local: nothing was posted."));
        return;
      }
      if (anchored.length === 0) {
        p.outro("Nothing anchored well enough to post.");
        return;
      }

      let selected = anchored;
      if (!options?.yes) {
        const picked = await multiSelectMenu<number>({
          message: "Which findings should be posted?",
          options: anchored.map((f, i) => ({
            value: i,
            label: `${f.path}:${f.line}`,
            hint: `${f.severity} · ${f.body.slice(0, 60)}`,
          })),
          initialValues: anchored.map((_, i) => i),
          pageSize: 10,
        });
        if (picked === null) {
          p.cancel("Review cancelled; nothing posted.");
          return;
        }
        selected = picked.flatMap((i) => {
          const finding = anchored.at(i);
          return finding ? [finding] : [];
        });
      }

      if (selected.length === 0) {
        p.outro("No findings selected.");
        return;
      }

      let event: ReviewEvent = "COMMENT";
      if (options?.approve) event = "APPROVE";
      else if (options?.requestChanges) event = "REQUEST_CHANGES";
      else if (!options?.comment && !options?.yes) {
        const chosen = await selectMenu<ReviewEvent>({
          message: "How should this review be submitted?",
          options: [
            { value: "COMMENT", label: "Comment", hint: "leave the findings without a verdict" },
            { value: "REQUEST_CHANGES", label: "Request changes", hint: "blocks merge until addressed" },
            { value: "APPROVE", label: "Approve", hint: "approve with the findings attached" },
          ],
          initialValue: selected.some((f) => f.severity === "blocker") ? "REQUEST_CHANGES" : "COMMENT",
        });
        if (!chosen) {
          p.cancel("Review cancelled; nothing posted.");
          return;
        }
        event = chosen;
      }

      if (!(await confirmOrAbort(`Post ${selected.length} comment(s) on #${num} as ${event.replace("_", " ").toLowerCase()}?`, { assumeYes: options?.yes, cancelText: "Nothing posted." }))) return;

      const comments: ReviewComment[] = selected.map((f) => ({
        path: f.path,
        line: f.line,
        body: `**${f.severity}** — ${f.body}\n\n<sub>via \`ggh pr review\`</sub>`,
      }));

      const { comments: filteredComments, dropped } = filterReviewComments(comments, rawDiff);
      if (dropped.length > 0) {
        p.log.warn(`${pc.yellow(String(dropped.length))} review comment(s) were dropped:`);
        for (const d of dropped) {
          p.log.message(
            `  ${pc.red("✖")} ${pc.cyan(`${d.comment.path}:${d.comment.line}`)} — ${d.reasons.join(", ")}`,
          );
        }
      }

      if (filteredComments.length === 0) {
        p.outro("No review comments passed the safety filter.");
        return;
      }

      const postSpinner = p.spinner();
      postSpinner.start("Posting review...");
      try {
        await submitPullRequestReview(num, { event, body: review.summary, comments: filteredComments });
        postSpinner.stop(pc.green(`Review posted with ${filteredComments.length} comment(s).`));
        p.outro("Done.");
      } catch (err) {
        postSpinner.stop(pc.red("Failed to post the review."));
        failFromGitHub(err);
      }
    });
}
