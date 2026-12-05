import { Command } from "commander";
import { getFlags, isAIExplicitlyDisabled, isNonInteractive, setFlags } from "../services/runtime.ts";
import {
  cancelWorkflowRun,
  getFailedRunLog,
  listWorkflowRuns,
  requireAuth,
  requireGitHubRepo,
  rerunWorkflowRun,
  viewWorkflowRun,
  type WorkflowJob,
  type WorkflowRun,
} from "../services/github.ts";
import { getCurrentBranch, isGitRepo } from "../services/git.ts";
import { generateReleaseNotesWithFallback } from "../services/ai/index.ts";
import { dryRun } from "../utils/flags.ts";
import { parsePositiveSafeInteger } from "../utils/numeric-target.ts";
import { sanitizeForAI } from "../utils/diff.ts";
import {
  confirmOrAbort, jsonOut,
  data,
  emitJson,
  fail,
  failFromGitHub,
  header,
  p,
  pc,
  printListing,
  reportAIFailure,
  searchablePicker,
  selectMenu,
} from "../utils/ui.ts";

/** Plain-text run summary, used when a read-only browse cannot prompt. */
function runSummary(run: WorkflowRun, jobs: WorkflowJob[]): string[] {
  const state = (value: { status: string; conclusion: string }) => value.status === "completed" ? value.conclusion || "completed" : value.status;
  const lines = [
    `${run.workflowName} · ${run.displayTitle}`,
    `  Status: ${state(run)}`,
    `  Branch: ${run.headBranch} · ${run.event}`,
  ];
  for (const job of jobs) lines.push(`  ${job.name}: ${state(job)}`);
  lines.push(run.url);
  return lines;
}

function conclusionTag(run: { status: string; conclusion: string }): string {
  if (run.status !== "completed") return pc.yellow("◷ " + run.status.replace("_", " "));
  switch (run.conclusion) {
    case "success":
      return pc.green("✓ success");
    case "failure":
      return pc.red("✖ failure");
    case "cancelled":
      return pc.dim("• cancelled");
    case "skipped":
      return pc.dim("• skipped");
    default:
      return pc.yellow("▲ " + (run.conclusion || "unknown"));
  }
}

/** Trims a CI log to the tail, which is where the actual failure almost always is. */
function tailLog(log: string, maxChars = 30_000): string {
  if (log.length <= maxChars) return log;
  return `[log truncated to the last ${maxChars} characters]\n` + log.slice(-maxChars);
}

/** Sanitizes a CI log before it is sent to an AI provider. */
export function prepareLogForAI(log: string, maxChars = 30_000): { text: string; redactedCount: number } {
  const prepared = sanitizeForAI(log, maxChars);
  return { text: prepared.text, redactedCount: prepared.redactedCount };
}

function parseRunId(runId: string): number | null {
  const id = parsePositiveSafeInteger(runId);
  if (id === null) fail(`Invalid run ID: ${runId}`, { code: "invalid_arguments" });
  return id;
}

export function registerRunCommand(program: Command): void {
  const runCmd = program
    .command("run [runId]")
    .alias("runs")
    .description("Inspect Actions runs, and explain failures with AI")
    .option("-b, --branch <branch>", "Filter to a branch (defaults to the current one)")
    .option("-s, --status <status>", "Filter by status, e.g. failure, in_progress")
    .option("-w, --workflow <name>", "Filter by workflow name")
    .option("--all-branches", "Do not filter by branch")
    .option("--limit <n>", "Maximum runs to list", "30")
    .option("-y, --yes", "Skip confirmation prompts for re-run")
    .action(async (runId?: string, options?: {
      branch?: string; status?: string; workflow?: string; allBranches?: boolean; limit?: string; yes?: boolean;
    }) => {
      header("GitHub Actions");
      const id = runId === undefined ? undefined : parseRunId(runId);
      if (id === null) return;
      if (!(await requireGitHubRepo()) || !(await requireAuth())) return;

      if (id !== undefined) {
        await showRun(id, options?.yes);
        return;
      }

      const branch = options?.allBranches
        ? undefined
        : options?.branch || (await isGitRepo() ? await getCurrentBranch() : undefined);

      // Read-only: --dry-run does not block listing.
      const s = p.spinner();
      s.start(`Fetching workflow runs${branch ? ` for ${branch}` : ""}...`);
      let runs: WorkflowRun[];
      try {
        runs = await listWorkflowRuns({
          limit: Number.parseInt(options?.limit ?? "30", 10) || 30,
          branch,
          status: options?.status,
          workflow: options?.workflow,
        });
        s.stop(`Loaded ${pc.green(String(runs.length))} run(s).`);
      } catch (err) {
        s.stop(pc.red("Failed to fetch runs."));
        failFromGitHub(err);
        return;
      }

      if (jsonOut(runs)) return;
      if (runs.length === 0) {
        p.log.info(pc.dim("No workflow runs matched."));
        return;
      }

      // Read-only browse: with no terminal there is nobody to pick, so print
      // the listing to stdout and exit 0 instead of cancelling a prompt.
      if (isNonInteractive()) {
        printListing(runs.map((run: WorkflowRun) => `${run.databaseId} ${run.workflowName} · ${run.displayTitle}  ${run.status === "completed" ? run.conclusion : run.status} · ${run.headBranch} · ${run.createdAt.slice(0, 10)}`));
        return;
      }

      const picked = await searchablePicker<number>({
        title: "Select a run:",
        items: runs.map((r: WorkflowRun) => ({
          value: r.databaseId,
          label: `${r.workflowName} · ${r.displayTitle}`,
          hint: `${r.status === "completed" ? r.conclusion : r.status} · ${r.headBranch} · ${r.createdAt.slice(0, 10)}`,
        })),
        pageSize: 10,
      });
      if (!picked) {
        p.cancel("Cancelled.");
        return;
      }
      await showRun(picked, (options as { yes?: boolean } | undefined)?.yes);
    });

  async function showRun(id: number, assumeYes?: boolean): Promise<void> {
    let detail;
    try {
      detail = await viewWorkflowRun(id);
    } catch (err) {
      failFromGitHub(err);
      return;
    }
    if (!detail) {
      fail(`Run ${id} not found.`, { code: "not_found" });
      return;
    }

    if (getFlags().json) {
      let log: string | null = null;
      let logStatus: "available" | "unavailable" | "not_applicable" = "not_applicable";
      let logError: string | undefined;
      if (detail.run.conclusion === "failure" || detail.jobs.some(job => job.conclusion === "failure")) {
        try {
          log = await getFailedRunLog(id);
          logStatus = log.trim() ? "available" : "unavailable";
        } catch (err) {
          logStatus = "unavailable";
          logError = err instanceof Error ? err.message : String(err);
        }
      }
      jsonOut({ ...detail, log, logStatus, ...(logError ? { logError } : {}) });
      return;
    }

    // Read-only browse: with no terminal there is nobody to act, so print the
    // summary to stdout and exit 0 instead of cancelling a prompt.
    if (isNonInteractive()) {
      printListing(runSummary(detail.run, detail.jobs));
      return;
    }

    const { run, jobs } = detail;
    p.log.step(`${pc.bold(run.workflowName)} ${pc.dim("·")} ${run.displayTitle}`);
    p.log.message(`  Status: ${conclusionTag(run)}`);
    p.log.message(`  Branch: ${pc.cyan(run.headBranch)} ${pc.dim("·")} ${run.event}`);

    const failed = jobs.filter((j) => j.conclusion === "failure");
    for (const job of jobs) {
      p.log.message(`  ${conclusionTag(job)} ${job.name}`);
      for (const step of job.steps ?? []) {
        if (step.conclusion === "failure") {
          p.log.message(`      ${pc.red("↳")} failed at step ${step.number}: ${pc.bold(step.name)}`);
        }
      }
    }

    if (failed.length === 0) {
      p.outro(pc.dim(run.url));
      return;
    }

    const action = await selectMenu<string>({
      message: `${failed.length} job(s) failed. What next?`,
      options: [
        { value: "explain", label: "Explain the failure with AI", hint: "reads the failed job log" },
        { value: "log", label: "Print the failed log", hint: "raw output" },
        { value: "rerun", label: "Re-run failed jobs" },
        { value: "cancel", label: "Do nothing" },
      ],
      initialValue: "explain",
    });
    if (!action || action === "cancel") return;

    if (action === "rerun") {
      if (dryRun(`re-run the failed jobs of ${id}`)) return;
      if (!(await confirmOrAbort(`Re-run failed jobs for run ${id}?`, { assumeYes, cancelText: null }))) return;
      try {
        await rerunWorkflowRun(id, { failedOnly: true });
        if (jsonOut({ action: "rerun", runId: id, failedOnly: true })) return;
        p.log.success(pc.green("Re-run requested."));
        p.outro("Done.");
      } catch (err) {
        failFromGitHub(err);
      }
      return;
    }

    const logSpinner = p.spinner();
    logSpinner.start("Downloading the failed job log...");
    let log: string;
    try {
      log = await getFailedRunLog(id);
      logSpinner.stop(log ? "Log downloaded." : pc.yellow("No log available."));
    } catch (err) {
      logSpinner.stop(pc.red("Failed to download log."));
      failFromGitHub(err);
      return;
    }
    if (!log.trim()) return;

    if (action === "log") {
      p.outro(pc.dim("Raw log follows on stdout."));
      data(log.endsWith("\n") ? log.slice(0, -1) : log);
      return;
    }

    if (isAIExplicitlyDisabled()) {
      p.log.info(pc.dim("AI is disabled. Printing the failed log instead."));
      data(log.endsWith("\n") ? log.slice(0, -1) : log);
      return;
    }

    const prepared = prepareLogForAI(log);
    setFlags({ aiDisabled: false });
    if (prepared.redactedCount > 0) {
      p.log.info(pc.dim(`${prepared.redactedCount} secret-like value(s) redacted from the log before AI analysis.`));
    }

    const aiSpinner = p.spinner();
    aiSpinner.start("Reading the log...");
    try {
      const { result, providerName, model } = await generateReleaseNotesWithFallback({
        tag: `CI failure in ${run.workflowName}`,
        commits: [
          "You are triaging a failed GitHub Actions run. From the log below, report:",
          "### What failed — the job and step, named exactly",
          "### Why — the actual error, quoted",
          "### Fix — the most likely change, concretely",
          "Ignore setup noise and warnings. If the log is inconclusive, say so.",
          "",
          tailLog(prepared.text),
        ],
      });
      aiSpinner.stop(`Triaged by ${pc.bold(providerName)} [${pc.cyan(model)}].`);
      p.note(result, "CI Failure");
      p.outro(pc.dim(run.url));
    } catch (err) {
      aiSpinner.stop(pc.yellow("Could not explain the failure."));
      reportAIFailure(err, "AI triage failed:");
      p.log.info(pc.dim(`Run \`ggh run ${id}\` again and choose "Print the failed log".`));
      if (getFlags().json) {
        emitJson({ id, error: "ai-failed" });
      }
      process.exitCode = 1;
    }
  }

  runCmd.command("rerun <runId>")
    .description("Re-run a workflow run")
    .option("-f, --failed", "Re-run only the failed jobs")
    .option("-y, --yes", "Skip the confirmation prompt")
    .action(async (runId: string, options?: { failed?: boolean; yes?: boolean }) => {
      header("Re-run Workflow");
      const id = parseRunId(runId);
      if (id === null) return;
      if (!(await requireAuth())) return;
      if (dryRun(`re-run ${id}`)) return;
      if (!(await confirmOrAbort(`Re-run ${options?.failed ? "failed jobs of " : ""}run ${id}?`, { assumeYes: options?.yes, cancelText: null }))) return;
      try {
        await rerunWorkflowRun(id, { failedOnly: options?.failed });
        if (jsonOut({ action: "rerun", runId: id, failedOnly: options?.failed === true })) return;
        p.log.success(pc.green("Re-run requested."));
        p.outro("Done.");
      } catch (err) {
        failFromGitHub(err);
      }
    });

  runCmd.command("cancel <runId>")
    .description("Cancel a workflow run")
    .option("-y, --yes", "Skip the confirmation prompt")
    .action(async (runId: string, options?: { yes?: boolean }) => {
      header("Cancel Workflow");
      const id = parseRunId(runId);
      if (id === null) return;
      if (!(await requireAuth())) return;
      if (dryRun(`cancel ${id}`)) return;
      if (!(await confirmOrAbort(`Cancel run ${id}?`, { assumeYes: options?.yes, cancelText: null }))) return;
      try {
        await cancelWorkflowRun(id);
        if (jsonOut({ action: "cancel", runId: id })) return;
        p.log.success(pc.green("Cancellation requested."));
        p.outro("Done.");
      } catch (err) {
        failFromGitHub(err);
      }
    });
}
