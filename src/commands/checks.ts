import { Command } from "commander";
import { getFlags } from "../services/runtime.ts";
import {
  getActivePullRequest,
  getPullRequestChecks,
  listPendingWorkflowRuns,
  parseRepoFlag,
  requireAuth,
  requireGitHubRepo,
  type CheckRunResult,
} from "../services/github.ts";
import { getCurrentBranch } from "../services/git.ts";
import { parsePositiveSafeInteger } from "../utils/numeric-target.ts";
import { fail, failFromGitHub, header, jsonOut, p, pc } from "../utils/ui.ts";
import { isDryRun } from "../utils/flags.ts";

type ChecksStatus = "none" | "passed" | "pending" | "failed";

const FAIL_STATES = new Set(["FAILURE", "FAIL", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
const PASS_STATES = new Set(["SUCCESS", "PASS", "SKIPPING", "SKIPPED", "NEUTRAL"]);

function summarizeChecks(checks: readonly CheckRunResult[]): { status: ChecksStatus; allDone: boolean } {
  if (checks.length === 0) return { status: "none", allDone: true };
  let failCount = 0;
  let pendingCount = 0;
  for (const check of checks) {
    const stateUpper = check.state.toUpperCase();
    if (FAIL_STATES.has(stateUpper)) failCount++;
    else if (!PASS_STATES.has(stateUpper)) pendingCount++;
  }
  if (pendingCount > 0) return { status: failCount > 0 ? "failed" : "pending", allDone: false };
  return { status: failCount > 0 ? "failed" : "passed", allDone: true };
}

export function registerChecksCommand(program: Command): void {
  program
    .command("checks [pr]")
    .description("CI status for this branch's pull request or a PR number")
    .option("-w, --watch", "Continuously watch checks until completion (human mode only; incompatible with --json and --agent)")
    .option("--timeout <seconds>", "Give up watching after this long", "1800")
    .option("--dry-run", "Show what would be checked without watching")
    .action(async (prArg?: string, options?: { watch?: boolean; timeout?: string; dryRun?: boolean }) => {
      if (options?.watch && getFlags().json && !isDryRun()) {
        fail("--watch cannot be used with --json or --agent. Omit --watch for a single check, or omit --json/--agent to stream progress.", { code: "invalid_arguments" });
        return;
      }

      const prNumber = prArg === undefined ? undefined : parsePositiveSafeInteger(prArg);
      if (prNumber === null) { fail(`Invalid pull request number: "${prArg}". Use a positive integer.`, { code: "invalid_arguments" }); return; }
      const explicitRepo = parseRepoFlag();
      if (explicitRepo && prNumber === undefined) {
        fail(`A pull request number is required with -R ${explicitRepo.repoArg}. Pass a PR number, e.g. \`ggh checks 123 -R ${explicitRepo.repoArg}\`.`, {
          code: "missing_input", requiredInputs: [{ name: "pr", description: `Pull request number in ${explicitRepo.repoArg}` }],
        });
        return;
      }

      header("CI Status Checks");

      if (!(await requireGitHubRepo())) return;

      if (!(await requireAuth())) return;

      const currentBranch = prNumber || explicitRepo ? null : await getCurrentBranch();
      const s = p.spinner();
      s.start(`Fetching Pull Request ${pc.cyan(prNumber ? `#${prNumber}` : (currentBranch ?? "HEAD"))}${explicitRepo ? ` in ${pc.cyan(explicitRepo.repoArg)}` : ""}...`);

      let activePr;
      try {
        activePr = await getActivePullRequest(undefined, prNumber);
      } catch (err) {
        s.stop(pc.red("Failed to fetch active Pull Request."));
        failFromGitHub(err);
        return;
      }
      if (!activePr) {
        const message = prNumber
          ? `Pull Request #${prNumber} not found${explicitRepo ? ` in ${explicitRepo.repoArg}` : ""}.`
          : `No active Pull Request found for branch ${currentBranch}.`;
        s.stop(pc.yellow(message));
        fail(message, { code: "not_found" });
        p.log.info("Create a Pull Request first with `ggh commit --pr` or `gh pr create`.");
        return;
      }

      const pr = activePr;
      async function fetchChecks(): Promise<CheckRunResult[]> {
        const checks = await getPullRequestChecks(undefined, pr.number);
        if (checks.length > 0 || !pr.headRefOid) return checks;
        return listPendingWorkflowRuns(pr.headRefOid);
      }

      if (getFlags().json) {
        let checks: CheckRunResult[];
        try {
          checks = await fetchChecks();
        } catch (err) {
          s.stop(pc.red("Failed to fetch CI checks."));
          failFromGitHub(err);
          return;
        }
        const { status } = summarizeChecks(checks);
        jsonOut({ pullRequest: pr, checks, status });
        if (status === "failed") {
          process.exitCode = 1;
        }
        return;
      }

      s.stop(`Found PR #${pc.bold(pc.green(String(pr.number)))}: ${pr.title}`);

      async function displayChecks(): Promise<{ status: ChecksStatus; allDone: boolean }> {
        const checks = await fetchChecks();
        if (checks.length === 0) {
          p.log.info("No CI status checks reported for this Pull Request.");
          return { status: "none", allDone: true };
        }

        for (const check of checks) {
          const stateUpper = check.state.toUpperCase();
          if (PASS_STATES.has(stateUpper)) {
            p.log.message(`  ${pc.green("✓")} ${pc.bold(check.name)} ${pc.dim(`(${check.description || "pass"})`)}`);
          } else if (FAIL_STATES.has(stateUpper)) {
            p.log.message(`  ${pc.red("✖")} ${pc.bold(check.name)} ${pc.red(`(${check.description || "failed"})`)}`);
          } else {
            p.log.message(`  ${pc.yellow("◷")} ${pc.bold(check.name)} ${pc.yellow(`(${check.description || "pending / in-progress"})`)}`);
          }
        }

        return summarizeChecks(checks);
      }

      let initial: { status: ChecksStatus; allDone: boolean };
      try {
        initial = await displayChecks();
      } catch (err) {
        failFromGitHub(err);
        return;
      }

      const finishOutro = (summary: { status: ChecksStatus; allDone: boolean }, dryRunMode: boolean) => {
        if (summary.status === "none") {
          p.outro("No CI checks reported.");
        } else if (summary.status === "passed") {
          p.outro(pc.green("All CI checks passed!"));
        } else if (summary.allDone) {
          // Non-zero so `ggh checks` is usable as a gate in scripts and CI.
          process.exitCode = 1;
          p.outro(pc.red("Some CI checks failed."));
        } else if (dryRunMode) {
          p.outro(pc.yellow("CI checks are still in progress (dry run: not watching)."));
        } else {
          p.outro(pc.yellow("CI checks are still in progress. Run `ggh checks --watch` to monitor."));
        }
      };

      // --dry-run forces a single fetch and never enters the watch loop.
      if (isDryRun() || !options?.watch || initial.allDone) {
        finishOutro(initial, isDryRun());
        return;
      }

      // Watch mode: back off from 5s toward 30s so a long queue does not hammer
      // the API, and stop at --timeout rather than looping forever.
      const timeoutSeconds = Number.parseInt(options?.timeout ?? "1800", 10) || 1800;
      const deadline = Date.now() + timeoutSeconds * 1000;
      let delayMs = 5_000;

      p.log.step(`Watching CI checks (up to ${timeoutSeconds}s, press Ctrl+C to stop)...`);

      for (;;) {
        if (Date.now() >= deadline) {
          process.exitCode = 1;
          p.outro(pc.yellow(`Gave up after ${timeoutSeconds}s; checks are still running.`));
          return;
        }

        await new Promise((res) => setTimeout(res, Math.min(delayMs, deadline - Date.now())));
        delayMs = Math.min(delayMs * 1.5, 30_000);

        console.clear();
        header(`Watching CI Checks (PR #${pr.number})`);
        let status: { status: ChecksStatus; allDone: boolean };
        try {
          status = await displayChecks();
        } catch (err) {
          failFromGitHub(err);
          return;
        }
        if (status.allDone) {
          finishOutro(status, false);
          return;
        }
      }
    });
}
