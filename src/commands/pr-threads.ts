import type { Command } from "commander";
import { readAttachmentBodyFile } from "../services/github/attachments.ts";
import { classifyGitHubError } from "../services/github/client.ts";
import { getReviewThreads, isReviewThreadId, mutateReviewThread, requireReviewThreadPermission, reviewThreadsSince, type ReviewThreadAction, type ReviewThreadsResult } from "../services/github/review-threads.ts";
import { getFlags, recordCompletedEffect, recordUncertainEffect, setCommandMutates } from "../services/runtime.ts";
import { dryRun } from "../utils/flags.ts";
import { parsePositiveSafeInteger } from "../utils/numeric-target.ts";
import { data, safeHumanText } from "../utils/output.ts";
import { confirmOrAbort, fail, failFromGitHub, jsonOut, p } from "../utils/ui.ts";

export function formatReviewThreads(result: ReviewThreadsResult): string {
  const files = new Map<string, ReviewThreadsResult["threads"]>();
  for (const thread of result.threads) {
    const group = files.get(thread.path) ?? [];
    group.push(thread);
    files.set(thread.path, group);
  }
  const lines = [`PR #${result.number} ${result.headSha} (base ${result.baseSha})`];
  for (const [path, threads] of files) {
    lines.push(`\n${safeHumanText(path)}`);
    for (const thread of threads) {
      const line = thread.line ?? thread.originalLine;
      const location = line === null ? "file" : thread.startLine === null ? `${line}` : `${thread.startLine}-${line}`;
      lines.push(`  ${location} [${thread.isResolved ? "resolved" : "unresolved"}]${thread.isOutdated ? " [outdated]" : ""} ${safeHumanText(thread.id)}`);
      for (const comment of thread.comments) {
        lines.push(`  @${safeHumanText(comment.author?.login ?? "deleted")}${comment.outdated ? " [outdated]" : ""}${comment.bodyTruncated ? " [body truncated]" : ""}`, safeHumanText(comment.body));
      }
    }
  }
  if (!result.threads.length) lines.push("No matching review threads.");
  if (!result.pagination.complete) lines.push("Pagination incomplete. Do not advance --since until a complete read.");
  return lines.join("\n");
}

export function registerPrThreadsCommand(pr: Command): void {
  const threads = pr.command("threads [number]")
    .description("Read or update pull request review threads")
    .option("--unresolved", "Only unresolved threads (default with --agent)")
    .option("--all", "Include resolved and unresolved threads")
    .option("--since <timestamp>", "Threads with comments created or edited after an ISO timestamp or returned cursor")
    .option("--max-body <n>", "Truncate bodies to n characters and flag affected comments")
    .action(async (number: string | undefined, options: { unresolved?: boolean; all?: boolean; since?: string; maxBody?: string }) => {
      const num = number === undefined ? undefined : parsePositiveSafeInteger(number);
      if (num === null) { fail(`Invalid PR number: ${number}`, { code: "invalid_arguments" }); return; }
      if (options.all && options.unresolved) { fail("Use either --all or --unresolved.", { code: "invalid_arguments" }); return; }
      const maxBody = options.maxBody === undefined ? undefined : /^\d+$/.test(options.maxBody) ? Number(options.maxBody) : NaN;
      if (maxBody !== undefined && (!Number.isSafeInteger(maxBody) || maxBody < 0)) {
        fail("Invalid --max-body. Use a non-negative integer.", { code: "invalid_arguments" }); return;
      }
      try { if (options.since !== undefined) reviewThreadsSince(options.since); }
      catch (error) { fail(error instanceof Error ? error.message : String(error), { code: "invalid_arguments" }); return; }
      try {
        const result = await getReviewThreads(num, {
          unresolved: options.unresolved || (getFlags().agent && !options.all), since: options.since, maxBody,
        });
        if (jsonOut(result)) return;
        data(formatReviewThreads(result));
      } catch (error) { failFromGitHub(error); }
    });

  const actions = [
    ["reply", "Reply to a review thread", "replied"],
    ["resolve", "Resolve a review thread", "resolved"],
    ["unresolve", "Reopen a resolved review thread", "unresolved"],
  ] as const satisfies readonly (readonly [ReviewThreadAction, string, string])[];
  for (const [action, description, effectName] of actions) {
    const command = threads.command(`${action} <threadId>`).description(description)
      .option("-y, --yes", "Confirm the review thread change");
    if (action === "reply") command.option("--body <text>", "Reply body").option("--body-file <path>", "Read the reply body from a file or - for stdin");
    command.action(async (threadId: string, options: { yes?: boolean; body?: string; bodyFile?: string }) => {
      setCommandMutates(false);
      if (!isReviewThreadId(threadId)) {
        fail("Invalid review thread ID. Use threads[].id from ggh pr threads --agent.", { code: "invalid_arguments" }); return;
      }
      let body: string | undefined;
      if (action === "reply") {
        if ((options.body === undefined) === (options.bodyFile === undefined)) {
          fail("Pass exactly one of --body or --body-file.", { code: "invalid_arguments" }); return;
        }
        try { body = options.bodyFile === undefined ? options.body : readAttachmentBodyFile(options.bodyFile); }
        catch (error) { fail(String(error), { code: "invalid_arguments" }); return; }
        if (!body?.trim()) { fail("The reply body is empty.", { code: "invalid_arguments" }); return; }
      }
      const repo = getFlags().repo ?? process.env.GH_REPO;
      const target = `${action} review thread ${threadId}${repo ? ` in ${repo}` : ""}`;
      if (dryRun(`${target}${body === undefined ? "" : ` with body ${JSON.stringify(body)}`}`)) {
        jsonOut({ status: "planned", action, threadId, body, repo }); return;
      }
      const prompt = `${target.charAt(0).toUpperCase()}${target.slice(1)}?`;
      if (!(await confirmOrAbort(prompt, { assumeYes: options.yes, initialValue: false }))) return;

      let permitted;
      try { permitted = await requireReviewThreadPermission(threadId, action); }
      catch (error) { failFromGitHub(classifyGitHubError(error, "review thread permission")); return; }

      const effect = `review_thread_${effectName}:${threadId}`;
      try {
        setCommandMutates(true);
        const result = await mutateReviewThread(action, threadId, body, permitted);
        recordCompletedEffect(effect);
        if (!jsonOut({ action, threadId, ...result })) p.log.success(`Review thread ${effectName}: ${threadId}`);
      } catch (error) {
        const failure = classifyGitHubError(error, "review thread mutation");
        if (failure.kind === "unknown" || failure.kind === "network") {
          recordUncertainEffect(effect);
          fail(`${failure.message} Check the thread before retrying.`, { code: "outcome_uncertain" });
        } else {
          setCommandMutates(false);
          failFromGitHub(failure);
        }
      }
    });
  }
}
