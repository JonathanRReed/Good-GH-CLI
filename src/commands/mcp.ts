import { Command } from "commander";
import { serveMcp, type McpTool } from "../services/mcp.ts";
import packageJson from "../../package.json";
import { header, p, pc } from "../utils/ui.ts";

/** Read-only tools over the MCP stdio protocol. */
function getTools(): McpTool[] {
  const tools: McpTool[] = [
    {
      name: "ggh_status",
      description: "Get repository, GitHub, and AI provider status in one call",
      inputSchema: { type: "object", properties: {} },
      handler: async () => {
        const { getStatus, getAheadBehind, getRepoRoot, worktreeList } = await import("../services/git.ts");
        const { getActivePullRequest, getGitHubAuthStatus } = await import("../services/github.ts");
        const [gitStatus, root, drift, activePr, ghStatus, wtList] = await Promise.all([
          getStatus(),
          getRepoRoot().catch(() => ""),
          getAheadBehind().catch(() => ({ ahead: 0, behind: 0, hasUpstream: false })),
          getActivePullRequest().catch(() => null),
          getGitHubAuthStatus().catch((): { authenticated: boolean; login?: string } => ({ authenticated: false })),
          worktreeList().catch(() => []),
        ]);
        return {
          repository: gitStatus.isRepo
            ? {
                root,
                branch: gitStatus.branch,
                detached: Boolean(gitStatus.isDetached),
                ahead: drift.ahead,
                behind: drift.behind,
                hasUpstream: drift.hasUpstream,
                staged: gitStatus.staged.length,
                unstaged: gitStatus.unstaged.length,
                untracked: gitStatus.untracked.length,
                conflicts: gitStatus.conflicts.length,
                worktrees: wtList.length,
              }
            : null,
          pullRequest: activePr,
          github: { authenticated: ghStatus.authenticated, login: ghStatus.login || null },
        };
      },
    },
    {
      name: "ggh_pr_view",
      description: "View a pull request (details, or current branch's PR if no number given)",
      inputSchema: {
        type: "object",
        properties: {
          number: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "PR number (omit for current branch's PR)" },
        },
      },
      handler: async (args) => {
        const { viewPullRequest, getActivePullRequest } = await import("../services/github.ts");
        let num = args.number as number | undefined;
        if (num === undefined) {
          const active = await getActivePullRequest();
          if (!active) throw new Error("No PR found for current branch.");
          num = active.number;
        }
        const pr = await viewPullRequest(num);
        if (!pr) throw new Error(`PR #${num} not found.`);
        return pr;
      },
    },
    {
      name: "ggh_pr_threads",
      description: "Read full pull request review threads with resolution state and revision SHAs",
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: "object",
        properties: {
          number: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "PR number (omit for current branch)" },
          state: { type: "string", enum: ["unresolved", "all"], description: "Default unresolved" },
          since: { type: "string", description: "ISO timestamp or returned cursor" },
          maxBody: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "Explicit body character limit" },
        },
      },
      handler: async (args) => {
        const { getReviewThreads } = await import("../services/github/review-threads.ts");
        return getReviewThreads(typeof args.number === "number" ? args.number : undefined, {
          unresolved: args.state !== "all",
          since: typeof args.since === "string" ? args.since : undefined,
          maxBody: typeof args.maxBody === "number" ? args.maxBody : undefined,
        });
      },
    },
    {
      name: "ggh_pr_list",
      description: "List open pull requests in the current repository",
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "integer", minimum: 1, maximum: 1000, description: "Maximum PRs to return (default 30)" },
          state: { type: "string", enum: ["open", "closed", "all"], description: "open, closed, or all (default open)" },
        },
      },
      handler: async (args) => {
        const { listPullRequests } = await import("../services/github.ts");
        return await listPullRequests({
          limit: args.limit as number | undefined,
          state: args.state as string | undefined,
        });
      },
    },
    {
      name: "ggh_issue_list",
      description: "List issues in the current repository",
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "integer", minimum: 1, maximum: 1000, description: "Maximum issues (default 30)" },
          state: { type: "string", enum: ["open", "closed", "all"], description: "open, closed, or all (default open)" },
        },
      },
      handler: async (args) => {
        const { listIssues } = await import("../services/github.ts");
        return await listIssues({
          limit: args.limit as number | undefined,
          state: args.state as string | undefined,
        });
      },
    },
    {
      name: "ggh_issue_view",
      description: "View a specific issue with full details and comments",
      inputSchema: {
        type: "object",
        properties: {
          number: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "Issue number" },
        },
        required: ["number"],
      },
      handler: async (args) => {
        const { viewIssue } = await import("../services/github.ts");
        const issue = await viewIssue(args.number as number);
        if (!issue) throw new Error(`Issue #${args.number} not found.`);
        return issue;
      },
    },
    {
      name: "ggh_checks",
      description: "Get CI/CD check runs for the current branch's pull request",
      inputSchema: {
        type: "object",
        properties: {},
      },
      handler: async () => {
        const { getPullRequestChecks } = await import("../services/github.ts");
        return await getPullRequestChecks();
      },
    },
    {
      name: "ggh_stack",
      description: "Get the current stacked branch graph",
      inputSchema: { type: "object", properties: {} },
      handler: async () => {
        const { getStackGraph, getStackAncestors, getStackDescendants } = await import("../services/git.ts");
        const { getCurrentBranch } = await import("../services/git.ts");
        const graph = await getStackGraph();
        const current = await getCurrentBranch();
        const ancestors = getStackAncestors(graph, current);
        const descendants = getStackDescendants(graph, current);
        const nodes = [...graph.values()].map((n) => ({
          branch: n.branch,
          parent: n.parent,
          ahead: n.ahead,
        }));
        return { current, ancestors, descendants, nodes };
      },
    },
    {
      name: "ggh_notifications",
      description: "List unread GitHub notifications",
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "integer", minimum: 1, maximum: 1000, description: "Maximum notifications (default 30)" },
        },
      },
      handler: async (args) => {
        const { paginateGhGlobal } = await import("../services/github.ts");
        const limit = args.limit as number | undefined ?? 30;
        const rows = await paginateGhGlobal("/notifications", {
          perPage: Math.min(limit, 100),
          maxPages: Math.ceil(limit / 100) || 1,
        });
        return rows.slice(0, limit);
      },
    },
    {
      name: "ggh_commits",
      description: "List recent commits on the current branch",
      inputSchema: {
        type: "object",
        properties: {
          count: { type: "integer", minimum: 1, maximum: 1000, description: "Number of commits (default 10)" },
        },
      },
      handler: async (args) => {
        const { getRecentCommits } = await import("../services/git.ts");
        return await getRecentCommits(args.count as number | undefined ?? 10);
      },
    },
    {
      name: "ggh_diff",
      description: "Get the staged or branch diff (sanitized for AI consumption)",
      inputSchema: {
        type: "object",
        properties: {
          type: { type: "string", enum: ["staged", "branch"], description: "staged or branch (default staged)" },
        },
      },
      handler: async (args) => {
        const { getStagedDiff, getBranchDiff, detectDefaultBranch } = await import("../services/git.ts");
        const { sanitizeDiffForAI } = await import("../utils/diff.ts");
        if (args.type === "branch") {
          const base = await detectDefaultBranch();
          const diff = await getBranchDiff(base);
          return { diff: sanitizeDiffForAI(diff).diff, base };
        }
        const diff = await getStagedDiff();
        return { diff: sanitizeDiffForAI(diff).diff };
      },
    },
    {
      name: "ggh_agent_brief",
      description: "Get session-start checkout identity plus the branch PR's CI, review, linked issues, and stack state",
      inputSchema: {
        type: "object",
        properties: {
          local: { type: "boolean", description: "Skip remote GitHub reads and return local checkout state only" },
        },
      },
      handler: async (args) => {
        const { buildAgentBrief, readBriefCheckout } = await import("../services/agent-brief.ts");
        const checkout = await readBriefCheckout();
        if (!checkout) throw new Error("Not inside a git repository.");
        return buildAgentBrief(checkout, { local: args.local === true });
      },
    },
    {
      name: "ggh_ci_why",
      description: "Extract bounded CI failure evidence for the branch pull request or a target PR/run",
      inputSchema: {
        type: "object",
        properties: {
          target: { type: "string", description: "PR number or run ID (omit for current branch's PR)" },
          run: { type: "boolean", description: "Interpret target as an Actions run ID" },
          maxBytes: { type: "integer", minimum: 0, maximum: 1_048_576, description: "Per-job evidence byte budget (default 6144)" },
          maxOutputBytes: { type: "integer", minimum: 1024, maximum: 1_048_576, description: "Total JSON byte cap (default 16384)" },
          context: { type: "integer", minimum: 0, maximum: 100, description: "Context lines around each match (default 2)" },
        },
      },
      handler: async (args) => {
        const { collectCiEvidence } = await import("../services/github/ci.ts");
        const { classifyGitHubError } = await import("../services/github/client.ts");
        const { capCiEvidenceOutput, CI_EVIDENCE_DEFAULTS } = await import("../services/ci-evidence.ts");
        const target = typeof args.target === "string" ? args.target.trim() : undefined;
        if (target && !/^[1-9]\d*$/.test(target)) throw new Error("Use a positive integer PR number or run ID.");
        if (args.run === true && !target) throw new Error("A run ID is required when run is true.");
        const maxBytes = typeof args.maxBytes === "number" ? args.maxBytes : CI_EVIDENCE_DEFAULTS.maxBytes;
        const maxOutputBytes = typeof args.maxOutputBytes === "number" ? args.maxOutputBytes : CI_EVIDENCE_DEFAULTS.maxOutputBytes;
        const context = typeof args.context === "number" ? args.context : CI_EVIDENCE_DEFAULTS.context;
        let result;
        try {
          result = await collectCiEvidence({ target, run: args.run === true, maxBytes, context, maxOutputBytes });
        } catch (err) {
          throw classifyGitHubError(err, "CI evidence");
        }
        const fatal = result.runs.length === 0 && result.failures.length === 0
          ? result.unavailable.find((item) => (item.source === "runs" || item.source === "run") && item.reason !== "No runs found for the PR head SHA.")
          : undefined;
        if (fatal) throw new Error(`Could not read CI evidence: ${fatal.reason}`);
        capCiEvidenceOutput(result, maxOutputBytes);
        return result;
      },
    },
    {
      name: "ggh_inbox",
      description: "Read review requests, your PRs that need a fix, and your PRs ready to merge, tied to local clones",
      inputSchema: {
        type: "object",
        properties: {
          filter: { type: "string", description: "Filter by owner or owner/repo" },
          limit: { type: "integer", minimum: 1, maximum: 50, description: "Maximum PRs per section (default 10, max 50)" },
        },
      },
      handler: async (args) => {
        const { INBOX_SECTIONS, readInbox, validInboxFilter } = await import("../services/inbox.ts");
        const { readProjectIndex } = await import("../services/projects/index-store.ts");
        const filter = typeof args.filter === "string" ? args.filter : undefined;
        if (filter !== undefined && !validInboxFilter(filter)) {
          throw new Error("Filter by an owner or owner/repo, such as acme or acme/demo.");
        }
        const limit = typeof args.limit === "number" ? args.limit : 10;
        let index: { clones: ReturnType<typeof readProjectIndex>["clones"]; updatedAt: string } = { clones: [], updatedAt: new Date(0).toISOString() };
        try { index = readProjectIndex(); } catch { /* A broken index costs only local cross-references. */ }
        const result = await readInbox({ limit, filter, clones: index.clones, indexedAt: index.updatedAt });
        const failures = INBOX_SECTIONS.flatMap((name) => {
          const section = result.sections[name];
          return section.state === "unavailable" ? [section.reason] : [];
        });
        if (failures.length === INBOX_SECTIONS.length) {
          throw new Error(`Could not read the inbox from ${result.host}: ${failures[0]}.`);
        }
        return result;
      },
    },
  ];
  return tools.map((tool) => ({ ...tool, annotations: { readOnlyHint: true } }));
}

export function registerMcpCommand(program: Command): void {
  program
    .command("mcp")
    .description("Run as a Model Context Protocol server (for AI tool integration)")
    .option("--list-tools", "Print available MCP tools and exit")
    .action(async (options?: { listTools?: boolean }) => {
      if (options?.listTools) {
        header("MCP Tools");
        const tools = getTools();
        for (const tool of tools) {
          p.log.message(`  ${pc.bold(pc.cyan(tool.name))} ${pc.dim(tool.description)}`);
        }
        p.outro(`${tools.length} tool(s) available.`);
        return;
      }

      await serveMcp(getTools(), packageJson.version);
    });
}
