# Changelog

All notable changes to this project are documented here.
This file follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## Unreleased

### Added

- Expose `ggh_agent_brief`, bounded `ggh_ci_why`, and `ggh_inbox` as read-only
  MCP tools; annotate every MCP tool with `readOnlyHint: true`, negotiate
  `protocolVersion` up to `2025-11-25`, handle `notifications/cancelled`, and
  return `isError: true` for tool-level failures.

### Fixed

- Classify failed `checks` and `pr diff` reads instead of returning exit 0 with
  empty results, keep zero-check and pending PRs distinct from all-passed
  (including queued or awaiting-approval workflow runs), refuse `checks --watch`
  with `--json`/`--agent`, and allow `checks <pr-number> -R owner/repo` without a local
  checkout.
- Query `mergeStateStatus` in `inbox` so `BLOCKED`, `BEHIND`, `DIRTY`, and
  `UNKNOWN` PRs are not reported as ready to merge, and include the auth
  preflight inside the 20-second deadline.
- Harden git and `gh` subprocesses: drop inherited `GIT_DIR`/`GIT_WORK_TREE`/
  `GIT_INDEX_FILE`/`GIT_COMMON_DIR` when an explicit `cwd` is passed (while
  letting explicit env overrides win), append `maintenance.auto=false` and
  `gc.auto=0` via `GIT_CONFIG_COUNT`, and set `GIT_TERMINAL_PROMPT=0` and
  `GH_PROMPT_DISABLED=1` in non-interactive runs.
- Bound `getStackGraph` `git rev-list` fan-out to at most 8 concurrent workers.
- Require an exact `--approve-plan` snapshot in agent mode for `pr create`, `repo create`, and `commit --pr`. In agent mode, create the commit locally before approving `commit --pr`.
- Report unconfirmed PR merges and native stack registration as uncertain. Stack retries keep the PRs already opened.
- Honor dry-run in the PR checkout menu. PR worktrees use the target repository's exact PR head and preserve existing branches.
- Reject invalid Actions run IDs before authentication. Read runs with `-R` outside a checkout.
- Require an explicit push destination when the upstream branch has a different name.
- Reply to, resolve, or reopen PR review threads. Post manual verdicts pinned to a PR head. Review previews skip AI and GitHub calls.

## 0.7.0-beta.1 - 2026-12-02

### Added

- Add `inbox`: review requests (direct and team), your PRs that need a fix
  (failing checks, changes requested, conflicts), and your PRs ready to merge,
  each tied to its local clone with a suggested next command. One bounded
  GraphQL request, a deadline, and per-section partial results. Read-only.
- `tidy --allow-unknown-under <dir>` approves plain Git checkouts strictly below
  one directory. Host worktrees (T3, Claude, Cursor, Codex) stay manual-only, and
  home directories and filesystem roots are refused.
- Link `stack submit` PRs as a native GitHub stack when the branches form one
  chain. Extend a matching stack, report conflicts without changing them, and
  opt out with `--no-native-stack`.
- Show issue artifacts (plans, documents, links) in `issue <number>` and its
  JSON. Older GitHub CLI versions report them as unavailable.
- Add `issue plan <issue> [file]` to save a plan as an issue artifact. It
  updates the plan with the same name as a new version instead of duplicating
  it, reports `no_op` for unchanged content, refuses ambiguous names, and needs
  `--approve-plan` in agent mode. `--show` prints the current plan to stdout.
- Add `agent brief`, one session-start read of checkout identity, the branch
  PR, CI counts with failing check names, the unresolved thread count, linked
  issues with artifacts, and native stack position. Each GitHub section reports
  its own availability under one 15-second deadline; `--local` skips GitHub.
- Add `agent schema <command>`, which returns one command's flags and result
  schema instead of the whole 160 KB contract. Aliases such as `st` resolve.
- Report `unpublished` (commits on no remote ref, including a detached HEAD's
  own), `aheadOfDefault`, and an unfinished `stackOperation` in `agent brief`.
  Suggest `pr create --dry-run` for unpublished work, `git switch -c` for
  detached commits, and `stack restack --continue`/`--abort` for a stopped
  restack, including with `--local`.

### Changed

- **Breaking:** `stack submit --agent` requires `--approve-plan <snapshotId>` from
  an identical `--dry-run --agent`; `--yes` no longer authorizes an agent
  submission. The snapshot binds the GitHub repository, each push URL, every
  branch's exact tip and parent tip, the draft flag, and the GitHub-stack choice.
  Humans can still pass `--yes`.
- **Breaking:** `stack submit` refuses a push remote whose URL is not a GitHub
  repository, more than one push URL, and branches behind their recorded parent.
  Run `ggh stack restack` first, or pass `--allow-stale`.
- **Breaking:** `stack submit` JSON reports `completed`, `remaining`, and
  `uncertain` as named effects (`push:<branch>`, `create_pr:<branch>`,
  `link_native_stack`) instead of branch names, and adds `snapshotId` and
  `plan`. It always opens Pull Requests in the planned repository.
- **Breaking:** `pr create` and `repo create` plans add `pushUrl`, the exact URL
  `git push` uses, and refuse more than one push URL or one with embedded
  credentials. Recovery records saved before this change cannot be resumed.
- Tidy plans a merged branch's deletion right after its checkout's removal in
  the same plan, with the same proofs, instead of in a second pass.
- Tidy prunes missing-worktree metadata per entry with `git worktree remove`, so
  one unsafe entry no longer blocks the others. A branch-backed entry can be
  pruned while its branch holds unpushed commits; the branch stays.
- **Breaking (agent contract):** add error codes `not_found`, `forbidden`,
  `rate_limited` (with `retryAfterSeconds` when GitHub reports it), `network`,
  and `precondition_failed`, and the retryability `after_delay`. `not_found` is
  `after_input`, `forbidden` is `never`, and `rate_limited` and `network` are
  `after_delay` for reads and `after_inspection` when a mutation's outcome is
  uncertain. `precondition_failed` means local or remote state blocked the
  command before any effect; it is `after_inspection` with no uncertain effects.
- **Breaking (agent contract):** a failed read no longer reports
  `effects.uncertain: ["command_effects"]`. Only commands that can mutate do.
- **Breaking (agent contract):** `needs_input` always has code `missing_input`
  or `confirmation_required` and names real flags or arguments in
  `requiredInputs`. Prompts without a single flag fail with `invalid_arguments`
  instead of naming `explicit_options`. `commit` without `-m` names `-m`, and
  its `--yes` gates name `--yes`.
- **Breaking (agent and JSON):** publication preflight reports state problems,
  such as a stale base, a diverged remote branch, or an unavailable repository,
  as `status: "failed"` with `precondition_failed` instead of `needs_input`.
  Real inputs report `required: "name"`, `"base"`, or `"remote"`.
- **Breaking:** `commit` with nothing staged and no terminal fails with
  `precondition_failed` and asks for `git add <paths>`, instead of a staging
  prompt that suggested `--all`. A clean tree reports `status: "no_op"` in its
  result instead of `succeeded` with `noOp: true`.
- **Breaking:** `status --agent` outside a repository fails with
  `invalid_arguments` instead of succeeding with `result: null`. Every command
  that needs a checkout uses the same code and message.
- **Breaking (agent contract):** `agent brief` reports `ahead` and `behind` as
  null without an upstream.
- `tidy` results carry `snapshotId` at the top level, like `pr create`.
- `review` resolves its checkout under the main clone, so a rerun from inside a
  review checkout reuses it instead of nesting another. A rerun at the same
  head reports `no_op` and `result.checkout: "reused"`, and revisions already
  present locally are not fetched again.
- `stack on` reports `no_op` when the parent is already recorded and keeps the
  recorded fork point.
- `projects` reports `projects_index_updated` only when a scan changed the
  index, not when only scan timestamps moved.
- Classify GitHub push-protection rejections (GH013/GH009, including AI-detected
  secrets) from `commit --push`, `pr create`, `repo create`, `operation resume`,
  `stack submit`, and `rename`. Git's remote output still streams live. ggh
  never retries the push, lists each secret's type, commit, path, and line,
  explains how to rewrite the unpublished commits and rotate the secret, and
  shows GitHub's bypass page only as a person's decision. `--agent` reports
  `push_protection_blocked` with retryability `never`, the findings in
  `error.pushProtection`, and the push as pending. Operation records mark the
  push `failed`, not uncertain.
- Accept `repo view [owner/name]` as an alias of the repository detail view,
  matching `gh repo view` muscle memory.
- Group top-level `--help` by workflow (Projects, Review & publish, Branches
  & stacks, CI, Agents, Native escapes), lead with the one-line pitch, and add
  three example invocations.

### Fixed

- `go` never jumps on a typo. Fuzzy matching runs against the project name and
  owner/repo only, never filesystem paths, and a match must be a run of adjacent
  characters or an in-order match that skips at most as many name characters as
  the query types. A miss exits nonzero with a clone suggestion; exact paths
  still resolve.
- `go` resolves from the saved project index instead of rescanning every root on
  every call. It refreshes only when the index cannot answer (a miss, or every
  indexed checkout has vanished) and retries once before reporting.
- Every `inbox` suggestion is now one self-contained command that works from any
  directory: remote commands carry `-R owner/repo` (`ci why`, `pr threads`,
  `pr view`, `pr merge`), and local ones start with `cd "$(ggh go ... --print)"`.
  `clone` registers each checkout it creates, so `go` finds it immediately even
  outside every scan root.
- `inbox` shows the base branch when it is not the default branch, warns when a
  PR is stacked on another open PR (`stacked on #N`), and no longer renders
  PRs without checks as plainly green ("no checks (unverified)").
- `inbox --limit` rejects invalid values (`0`, `abc`, negatives) with a clear
  error instead of silently defaulting, and says when a value is clamped to 50,
  in the warning and in the JSON payload (`requestedLimit`).
- Keep push and pull request CI runs separate in `ci why`, retain completed
  failures at the head SHA, and report disagreements with failed PR checks.
- Group identical CI errors, cap total stdout with `--max-output-bytes`, and
  report omitted evidence. Keep `--max-bytes` as the per-job evidence limit.
- Name the repository and PR in CI evidence, and omit annotation truncation
  metadata when all annotations fit.
- Report uncommitted changes in every checkout in `lost`, including plain Git
  and ggh worktrees. Exclude ignored files from dirty state.
- Skip missing and prunable worktrees during bulk sync so other checkouts can
  still update. Label offline dry-run outcomes with their last fetch timestamp.
- Scope project warnings and broken-checkout items to the selected projects;
  summarize broken checkouts elsewhere without assigning them to another clone.
- Batch `lost` commit and reflog walks, inspect clones with bounded workers,
  and show terminal progress on stderr. Sort discovery gaps and lost items.
- Suggest distinct, unused recovery branch names. Label completed restack
  pre-images separately when the saved checkpoint matches the branch tip.
- `tidy --fetch` snapshots can now be approved. They bind the exact refs and
  OIDs the fetch observed instead of its timestamp, and the fetch is reported as
  a completed `fetch:<clone>:<remote>` effect, including in a dry run.
- `pr create` plans showed the fetch URL while publication pushed to the push
  URL. The plan now shows and binds the push URL, and execution refuses if it
  changed before any push.
- Missing-worktree pruning also keeps entries with staged index content,
  per-worktree refs, an operation in progress, or reflog commits nothing else
  keeps.
- Merge stacked PRs through GitHub's async merge API; the legacy merge path
  refuses them. Disclose every PR the merge lands, recheck their heads after
  confirmation, refuse `--auto`, and report merged, queued, or unknown.
- Report an unreachable GitHub (offline, dead proxy) as `network` with gh's own
  error, instead of "GitHub CLI is not authenticated".
- `pr view <n>`, `issue <n>`, `run <id>`, and `repo view` report a missing
  target as `not_found` and network or permission failures as such, instead of
  treating every failure as missing. `pr view <n>` says the PR was not found
  rather than "No PR found for the current branch".
- Strip raw GraphQL response bodies from error messages.
- `go`, `projects`, and `sync` report a query with no matching project as
  `not_found`; an ambiguous one names the real argument (`query` or `project`).
- `stack restack` during a stopped restack names it and points at `--continue`
  or `--abort` instead of "Cannot restack from a detached HEAD".
- Print read-only browse output instead of cancelling when there is no terminal:
  `pr`, `pr <n>`, `pr list`, `issue`, `issue <n>`, `run`, and `switch` list or
  summarize on stdout and exit 0. Cannot-prompt hints now name only flags the
  running command actually declares.
- Report commander usage errors (missing arguments, unknown options) exactly
  once, and replace the internal `(outputHelp)` sentinel from `ggh help
  <unknown>` with a clean unknown-command message.
- Fail fast with "Not in a GitHub repository; pass -R owner/repo." when GitHub
  commands run outside a repository, instead of dumping the raw `gh` error or
  reporting a missing issue.
- Fall back to 80 columns when the terminal width reports zero instead of
  collapsing every table row to an ellipsis; keep 100 columns when piped.
- Keep the projects table readable: never shrink Name below the longest name
  (capped at 28), shrink other columns first, drop all-zero columns such as an
  unused Stashes column, replace per-row "stale" labels with one "cached
  <age>" header line, say "N dirty checkouts", and truncate checkout paths in
  the middle so the leaf directory stays visible.

## 0.6.0-beta.1 - 2026-10-22


### Added

- Make bare `ggh` a local projects table. Add bounded discovery, separate clone
  and checkout identities, host provenance, private index/status caches, context
  cards, scan roots, registration, exclusions, and explicit coverage gaps.
- Add `go` and `init zsh|bash|fish|pwsh` for shell navigation, with ambiguous-name
  handling, literal path transport, and editor/T3 launch options.
- Extend `clone` with alias `get`, `clone_root`, `--to`, `--ask`, paginated
  repository discovery, origin-verified reuse, progress/stall reporting,
  provenance markers, protocol selection, and guarded SSH-to-HTTPS fallback.
- Add `projects --remote`, bare `ggh --remote`, and `--uncloned`. Share remote
  reads across clones, batch and serialize requests, reserve foreground quota,
  retry transient failures in smaller batches, and report field freshness and
  partial failures within a 20-second remote deadline.
- Add `sync --all` and named-project sync with bounded workers, per-clone
  deadlines, fast-forward-only updates, unsafe/host-checkout skips, and partial
  effect reports. Remote fork sync requires an explicit option and confirmation.
- Add `tidy` with exact-tip deletion proofs, digest-bound approvals, fresh safety
  checks, per-clone locks, and journals. Keep host checkouts manual-only and
  separate missing-worktree metadata pruning from removing checkouts.
- Add optional `tidy --audit` with bounded metadata, provider consent, validated
  recommendations that can only narrow safe actions, and private audited snapshots.
- Add `lost` for unpublished branch/detached commits, stashes, dirty host
  checkouts, and broken gitdirs. Count commits once per clone, show fetch age,
  and offer explicit `--fetch` plus suggested recovery commands.
- Add `review` with safe reusable checkouts, editor and terminal fallbacks,
  explicit inspection marks, incremental review, and rewritten-history warnings.
- Add read-only `ci why` with revision-linked failed steps, annotations,
  full-job log fallback, bounded evidence, and explicit truncation/unavailability.
- Add lossless `pr threads` reads with nested pagination, edited-comment cursors,
  revision SHAs, resolution/outdated state, and a read-only MCP tool.
- Add a coding-agent skill, schema-generated reference, guarded skill installer,
  and result schemas for the new workflows.
- Add an offline agent benchmark with pinned Zod/VS Code captures, dirty-repo
  controls, evidence-recall checks, output bytes, and disclosed native-tool wins.
  Add 20 exact-scope mutation fixtures using local Git repositories and remotes.
- Add `make smoke` to compile, temporarily install, and check the native binary
  against local bare remotes with isolated HOME/config and asserted JSON results.

### Changed

- Show only actionable clones in default `tidy` output; aggregate keep reasons,
  host worktrees, and broken checkout directories. `--verbose` restores every clone.
- Keep every affected clone visible in `lost` with one summary line each, expanding
  branch detail for the highest-ranked clones within an 80-line budget. Use
  `lost <project>` or `--verbose` for full detail.
- Replace `default_clone_dir` with `clone_root` and `--dir` with `--to`.
  Clones still default to the current directory.
- Compact agent status into full HEAD identity, XY/path tuples, rename sources,
  and submodule markers. `--full` retains raw porcelain-v2 records. Clean status
  measures 181 bytes versus native porcelain-v2's 121 in both pinned captures.
- Keep status local unless `--remote` or `--providers` is requested. Remove
  duplicated workflow jobs and fetch failed logs before returning machine output.
- Fit project and cleanup views to terminal width, retain full JSON proofs, and
  show cached project rows before refreshing warm terminal views.
- Pack the embedded skill reference and share response validators. Set the
  single-bundle CI limit to 714,271 bytes; document attribution and headroom.
- Rewrite the README around projects, navigation, guarded upkeep, and agent use.

### Removed

- Remove `label`, `secret`, `variable`, `gist`, `search`, `browse`, `workflow`,
  and `release`; use native arguments through `ggh gh`.
- Remove `changelog`, team snapshots, and AI triage. Generate GitHub release notes
  with native gh and maintain the local changelog by hand.
- Move draft restore/list into named stash commands. Remove AI stash naming;
  existing `ggh-draft:` stashes still restore.
- Remove notification view/unsubscribe actions; keep list and mark-read.

### Fixed

- Read a finished job's log through the jobs API in `ci why` while its workflow
  run is still in progress, instead of reporting the log unavailable.
- Keep SSH agent authentication available during tidy remote-branch deletion,
  disable interactive SSH prompts, and report authentication denial as refused.
- Serialize tidy, sync, and cleanup fetches with one lock per clone. Sync waits
  up to 30 seconds for another mutation.
- Share agent-host detection across project discovery, sync, tidy, lost, and
  project views, including Codex, global Cursor, and configured host directories.
- Honor `COLUMNS` for piped project and cleanup output, default to 100 columns,
  and count the log prefix in line widths.
- Honor `GGH_CONFIG_DIR` without hiding gh authentication. Drop the derived SSH
  port when an enterprise clone falls back to HTTPS.
- Resolve main checkouts to their working directory when discovered through an
  external worktree. Batch unpublished walks and give checkouts separate deadlines.
- Cache only successful remote fields per host/login/repository; retry failures
  rather than caching a timeout for every clone.
- Report completed and uncertain effects for review, clone, project writes,
  launches, and single-repo sync. Keep sync dry runs from fetching or pruning.
- Bind commits to the previewed HEAD, branch, and index; preserve partial staging,
  reject stale previews and hook-added publication content, and keep recovery refs.
- Recheck squash state and expected tips; allow clean-index message-only amend.
  Publish stack-lock owner metadata atomically to prevent initializing-lock races.

### Security

- Restrict fetch pruning to remote-tracking refs, including mirror and bare
  clones, preserving unpublished branches and ggh review pins.
- Protect ignored files during worktree removal and repeat tidy's file-state
  check immediately before removal.
- Delete gone branches with an expected-old-OID check so concurrent ref movement
  cannot discard unpublished work.
- Keep tidy candidates with unpublished branch or checkout HEAD reflog commits.
  Scan at most 1,000 entries, keep longer logs, and report reflog-only work in lost.
- Require publication proofs fetched within tidy_max_fetch_age_days, default 30.
  Keep unknown fetch ages and missing checkouts on uncertain or unmounted volumes.
- Strip terminal controls from human commit, branch, and PR-thread output while
  preserving raw JSON.
- Keep agent-host checkouts manual-only during tidy. Record ggh creation in each
  checkout's private Git directory; foreign linked worktrees require exact-path
  `--allow-unknown` approval even when ggh created the clone.
- Pin merges to the reviewed head, reread GitHub state, and clean up only after
  confirmed merges. Report queued, auto-merge-enabled, and unknown outcomes.
- Keep review checkouts separate from development setup. Copy environment files
  only when development worktrees explicitly request `--copy-env`.
- Preserve worktree lock/prune/path state with NUL-delimited parsing and recheck
  identity and changes before removal. Add an opt-in subprocess env allowlist.
- Pin pushes to one source OID and destination, disable scope-expanding Git
  settings, and use exact expected-OID leases for forced updates and remote deletes.
- Protect unpublished and checked-out branches during single-repo sync cleanup,
  including with `--force`. Unknown deletion proof means keep.

## 0.5.0-beta.2 - 2026-10-15

### Workflow and release qualification

- Parse repository targets in linear time, including long malformed arguments.
- Preserve existing fetch mappings for branch names containing literal dollar
  replacement tokens.

- Add versioned `--agent` output and schema discovery, exact approval snapshots,
  metadata-only publication recovery, and owner-aware operation locks.
- Add recoverable multiline PR editing through the configured Git editor.
- Fix stack PR head selection and branch upstream setup in single-branch clones.
- Require Git 2.31 before managed workflow effects. Detect installed `gh`
  capabilities and provide versioned platform installation and repair guidance.
- Bound optional provider checks during status. Keep normal AI availability
  checks independent, and preserve JSON and native escape output.
- Disable repository dotenv and Bun preload configuration in native builds and
  installed launchers so repository files cannot change user AI policy.
- Remove terminal control commands from managed human output while retaining
  styling, Unicode, and machine-readable values.
- Add real terminal, cross-user Windows storage, process-tree, native installation,
  offline demo, and validated packaged performance checks to release qualification.
- Audit regression coverage, remove redundant assertions, and retain behavioral
  protections for cancellation, partial publication, stale approval, and recovery.



### Added

- Add explicit `ggh git`, `ggh gh`, and `ggh --` escape commands. Unknown
  commands no longer run as Git. Disable AI generation by default, with
  user-owned `ai_enabled` and per-command `--ai` / `--no-ai` controls.
- Infer private repository creation from the current Git root, name, `origin`,
  and current branch. Add a one-confirmation repo flow and shared setup for
  PR creation and `commit --pr` when no GitHub remote exists.
- Add repeatable PR and issue media attachments with capability checks,
  configured public-only fallback, and partial-result reporting.
- Record local operation status, revisions, resources, reported AI usage, and
  explicit evidence references. Add list, view, evidence, and prune commands.
- Add resumable stack restack recovery with conflict continuation, abort,
  saved branch tips, and force-with-lease checks during explicit submission.
- Add opt-in `ggh stack list --remote` status for pull request review and CI,
  with bounded lookups, plus local Git and GitHub CLI checks in `config doctor`.

### Fixed

- Require `--yes` or an explicit message before a no-input squash rewrites
  history with an inferred commit message.
- Resolve selected Git paths from the repository root, including nested working
  directories, staged-object checks, split commits, conflict resolution and
  review patches. Treat selected filenames literally, not as Git pathspecs.
- Restore both sides of staged renames without overwriting untracked replacement
  files. Discard partially staged files once and emit the documented JSON result.
- Fail closed when Git cannot read status instead of reporting a clean tree.
- Honor explicit push destinations and branch names without publishing other
  matching branches. Preserve configured push-remote precedence and leave
  unqualified upstream pushes under Git's normal configuration.
- Collect squash messages before rewriting history, reject malformed counts and
  stale previews, support full-history squashes on named branches, and retain
  the original history under `refs/ggh/squash/<original-head>` for recovery.

- Confine cache cleanup to validated, owned entries; disable caching on unsafe
  roots and isolate responses by repository, host, and authenticated account.
  Environment-token sessions bypass disk caching.
- Split commits now validate the complete AI proposal and commit exact staged
  blobs through a private index. Unstaged edits remain untouched; partial
  failures retain completed commits, remaining staged work, and a checkpoint.
- Enforce AI deny/dry-run flags, forward `--no-verify`, and allow local explicit
  commits without gh. AI split failures now return a nonzero status.
- Replace recursive pre-commit workflows with a noninteractive `hook check`;
  resolve hooks and local excludes through Git, including linked worktrees
  and custom hooks paths. Validate hook edits as well as installation.
- Separate repository-default, PR-base, and local comparison references. Fix
  deep-stack submission, reject invalid/cyclic parent pointers, and ensure
  restack continuation/abort previews never modify a rebase.
- Check the staged object rather than its working copy for large-file limits.
- Preserve API argument boundaries, fix notification API routing, support
  explicit remote targets for PR/label/workflow reads, emit JSON for config
  values, and reject malformed numeric configuration.
- Validate and bound MCP envelopes, input lines, tool parameters and responses;
  implement the declared protocol's ping and initialization lifecycle.
- Decode quoted Git paths before sensitive-file filtering and fail closed on
  unparseable file identity. Bound subprocess output and preserve inherited
  environment keys when callers supply overrides.

- Follow-up review: support detached-HEAD splits and optional model body fields,
  validate plugin metadata, honor Enterprise hosts from GH_REPO, require a local
  worktree for PR checkout, and refuse publishing empty release notes.
- Parse custom hook commands as literal quoted arguments without shell expansion;
  preserve safe custom hook basenames and Windows path separators.

### Hardened

- Isolate each Git service test in its own repository. Extend native checks from
  52 to 64 cases and require positive evidence that custom hooks and valid
  plugins actually execute, while malformed plugins remain unloaded.
- Refuse remote/cloud Ollama endpoints and unverified model aliases before
  sending prompts. Isolate coding-client working directories and disable Claude
  tools, MCP discovery, customizations and session persistence.
- Add plugin-disabled recovery with GGH_NO_PLUGINS=1 and portable plugin URLs.
- Add native regression cases and cross-platform index-transaction tests.
- Build releases from one immutable tag commit with pinned Bun and action SHAs;
  verify the actual native binaries and packed npm artifact before publishing.
- Make npm publication explicit and independently verified. Remove unchecked
  post-merge lockfile changes; dependency PRs must include a frozen-valid lock.

## 0.4.0-beta.2 - 2026-09-04

### Security

- Replaced four regular-expression paths that CodeQL identified as potential
  denial-of-service risks. Private-key redaction, clone suffix trimming, clone
  directory extraction, and worktree directory naming now run in bounded or
  single-pass time on untrusted input.

## 0.4.0-beta.1 - 2026-09-04

### Added

- New commands: `ggh alias` (expanding shortcuts, wired into parsing),
  `ggh draft` (AI-described stashes), `ggh hook` (git hook management),
  `ggh ignore` (`.gitignore` management), `ggh mcp` (MCP server for AI tools),
  `ggh plugin` (community plugins), `ggh team` (stack sharing via secret
  gists), and `ggh triage` (read-only AI inbox triage)
- Real subcommands for `draft` (`create`, `list`, `resume|pop`,
  `drop|delete`), `hook` (`list`, `install`, `remove|delete`, `edit`),
  `alias` (`list`, `set`, `remove|delete`), `ignore` (`list`, `add`,
  `remove|delete`), `plugin` (`list`, `install`, `remove|uninstall|delete`),
  `team` (`publish`, `pull|view`, `list`), `secret`/`variable`
  (`list`, `set`, `delete`), `label` (`list`, `create`, `edit`, `delete`),
  `gist` (`list`, `view`, `create`, `edit`, `delete`), `workflow` (`list`,
  `view`, `run`, `enable`, `disable`), `notifications` (`list`, `view`,
  `mark`, `unsubscribe`), `release` (`list`, `view`, `create`, `delete`,
  `upload`, `download`), and `stash` (`push|save`, `list`) — legacy
  positional actions keep working, and `--help` now lists every action
  with examples
- `tests/safety-net.test.ts` — 11 hermetic black-box tests for the paths most
  likely to break: alias expansion, draft/hook `--dry-run` ordering, `--json`
  on empty results, mutating `api --dry-run`, and read-only lists under
  `--dry-run --json`
- `ggh triage -R/--repo` — scopes issues to another repository
  (notifications are account-global and ignore it)
- Developer-ID-signed universal macOS DMG packaging with arm64 and x86_64
  binaries, completions, a man page, and an isolated installer smoke test
- Windows CI and a Windows standalone release smoke test
- CodeQL analysis on main, pull requests, and a weekly schedule
- A repository-grounded threat model in `docs/THREAT-MODEL.md`

### Changed

- `src/services/git.ts` split into `git/exec.ts`, `git/branch.ts`,
  `git/stack.ts`, `git/worktree.ts`, and `git/stash.ts` behind the same
  facade; `src/services/github.ts` into `github/client.ts`, `repos.ts`,
  `prs.ts`, `issues.ts`, `runs.ts`, and `releases.ts`; prompts moved from
  `src/utils/ui.ts` to `src/utils/prompts.ts`. No import path changes for
  callers
- Test-only helpers (`hasRemote`, `getUnmergedCommits`) moved from
  `src/services/git.ts` to `tests/git-helpers.ts`
- Read-only lists (`pr`, `issue`, `run`, `release list/view`, `gist`,
  `workflow`, `notifications`, `label`, `stack`) no longer block on
  `--dry-run`, so `--dry-run --json` returns data instead of empty output
- Error IDs standardized: `PR #N not found.`, `No PR found for the current
  branch.`, `Invalid run ID`
- `ggh mcp` reports the real package version instead of a hardcoded one, and
  `ggh_checks` no longer advertises a `branch` parameter it ignored
- `ggh --help` groups commands (Status, Daily loop, GitHub, Local
  workflow, Extensions, Setup) instead of one 40-command wall
- `scripts/demo.sh` — hermetic 60-second tour (temp repo, no network, no
  auth, no AI calls)
- AI provider probing memoized for 60s, so `status --watch` stops
  respawning CLIs every cycle
- `ggh status` closes with "Setup incomplete" instead of "All systems
  operational." when GitHub/AI setup has warnings
- Typo forgiveness: `ggh prr` suggests `ggh pr` instead of forwarding to
  git's irrelevant guesses; git's own words and your git aliases always win
- Performance: `gh auth` memoized per process, submodule scan skipped
  without `.gitmodules` (`status --json` down ~20%), provider probing
  already memoized; budgets in CI and receipts in `docs/PERF.md`
- `process.on("SIGPIPE")` exits 0, so `ggh log | head` behaves like
  ripgrep under `set -o pipefail`
- Shared helpers replace hundreds of duplicated blocks: `jsonOut()` for the
  `--json` triplet (~90 sites), `confirmOrAbort()` for confirm+cancel flows
  (~60 sites, with `assumeYes` now compulsory), `unknownAction()` for the
  eleven "Unknown X action" errors (messages byte-identical)
- `assumeYes` audit: `pr` merge/ready, `run` re-run, `plugin`
  install/remove, and new `worktree remove -y` all honour `-y` now
- `execGitWithRetry` takes `stdio`/`input` and is now the single policy for
  every mutating git call (push, pull, clone, apply, prune)
- Prompt frame math (`visibleWindow`, `terminalColumns`, `eraseFrame`)
  shared by all three pickers and covered by `tests/prompts.test.ts`
- Distro-ready: generated `man/ggh.1` (freshness enforced in CI), portable
  `Makefile` (`PREFIX`/`DESTDIR`, standalone + lean installs, completions,
  uninstall), `docs/PACKAGING.md` with an Arch PKGBUILD sketch, and man
  page + completions attached to GitHub releases
- Dead code removed: `paginateGhApi`, `stripLockfilesFromDiff`,
  `isValidBranchName` export (test-only surface moved into tests)
- The mutating-command contract test now covers the full helper surface
  instead of seven names, with method-call false positives excluded
- `noUncheckedIndexedAccess` enabled: 97 possibly-undefined indexing sites
  fixed with guards, defaults, and iterator refactors (zero `!` assertions);
  test-only surface adjusted to match
- `getAheadOfDefault` overlaps its branch probes instead of three sequential
  spawns
- Hosted AI now requires explicit user consent before repository content reaches
  Codex, Grok, or Claude. Ollama stays local
- Project `.ggh.json` files may set only commit style. They cannot change AI,
  fallback, consent, model, timeout, or user path policy
- Secrets and long-form GitHub bodies travel through stdin instead of process
  arguments
- CI startup and status budgets tightened to 2 seconds and 10 seconds

### Fixed

- Aliases were stored but never expanded (`ggh ci` fell through to git);
  expansion now happens before parsing, with recursion cap and debug tracing
- `ggh draft resume/drop --dry-run` prompted instead of previewing with
  multiple drafts; `ggh hook install --dry-run` prompted on overwrite;
  `ggh hook edit --command` ignored `--dry-run`
- `ggh pr` merge/close/reopen and `ggh run` re-run confirmations ignored
  `-y/--yes`, breaking scripts; `ggh commit --split --dry-run` billed AI
- `--json` paths that emitted empty stdout: `ignore --list` without a file,
  duplicate adds, `hook edit` display, `draft` create/resume/drop, `triage`
  empty/AI-failure, `team publish --dry-run`, `plugin` (flag unreachable)
- Raw `process.stdout.write` in `run`, `status --watch`, `config get`, and
  `changelog --json` replaced with the `data()`/`emitJson()` channels;
  `status --watch --interval abc` no longer busy-loops on `NaN`
- Mutating `api --dry-run` detection regex could never match (leading `\b`
  before `-`); `plugin` validation required only the substrings "export" and
  "register"
- Interactive secret entry echoed values into terminal scrollback
- The Node launcher used a shell on Windows, allowing metacharacters in CLI
  arguments to be interpreted by `cmd.exe`
- Duplicated parent and child options silently dropped explicit values such as
  `--yes`, filters, and bodies on nested commands
- Worktree creation recursively deleted an existing non-worktree directory
- Bare `ggh release` and `ggh workflow` invocations rejected their documented
  default list action

## 0.3.0 — 2026-09-03

### Added

- `ggh issue create --ai` — AI generates a structured issue body (Description,
  Steps to reproduce, Expected, Actual) from the title and optional `--notes`,
  with accept/edit/regenerate before opening, and the same provider fallback
  chain as `ggh commit`
- `ggh issue create --notes <text>` — reporter notes to steer AI body generation
- `ggh issue create --provider <provider>` — override the AI provider for one
  invocation
- `--json` support on `squash`, `undo`, `rename`, `resolve`, `discard`, and
  `switch`
- `--dry-run` support on `checks`, `clone`, `search`, `resolve`, and `status`;
  `run` and `switch` now advertise `--dry-run` through the global flag decorator
  (the dead checks already in their code now fire)
- `ggh stack submit` — push every branch in a stack and open one PR per branch
  against its real parent, with `--force-with-lease` when the remote is behind

### Changed

- `ggh sync` now deletes safe branches with `git branch -d` (not `-D`); only
  `--force` opts into `-D`. Failed deletions are reported instead of silently
  swallowed, and the JSON output includes a `failed` array
- `ggh discard` now requires `--include-untracked` to delete untracked files
  named as explicit arguments, not just when `--all` is used
- `ggh worktree add` no longer calls the AI provider in `--dry-run` mode; it
  produces a best-effort slug from the input instead
- `ggh commit` feature-branch prompt now validates the branch name with
  `validateBranchName` (rejects spaces, leading dashes, `HEAD`, `..`, etc.)
  before passing it to `git checkout -b`
- `ggh commit --provider` help text now lists all four providers (codex, grok,
  claude, ollama) instead of only two
- README now documents `issue create --ai`, `pr review --approve`, `pr merge
  --auto`/`--no-delete-branch`, `pr diff`/`edit`, `repo list`/`delete`/`archive`/
  `unarchive`/`rename`/`edit`/`sync`, `release view`/`download`/`upload`/`delete`,
  `config doctor`/`get`/`unset`, `search`, `notifications`, `browse`, `label`,
  `secret`, `variable`, `gist`, `workflow`, and GitHub Enterprise (GHES) setup

### Fixed

- `ggh stack restack`, `stack next`, and `stack submit` now guard against
  detached HEAD instead of producing confusing failures or branches named `HEAD`
- `ggh sync` always force-deleted (`-D`) every stale branch even without
  `--force`, defeating the safe/unsafe split it advertised
- `ggh discard <file>` could delete untracked files without `--include-untracked`
  when they were named as explicit arguments
- `ggh worktree add --dry-run` made a network call to the AI provider before
  deciding not to create the worktree
- `ggh commit` accepted invalid branch names (spaces, leading `-`, `HEAD`, `..`)
  in the feature-branch prompt, which then reached `git checkout -b`

## 0.2.0 — 2026-09-03

### Added

- Pull request lifecycle: `create`, `view`, `merge`, `ready`, `close`, `reopen`,
  `comment`, `edit`
- `ggh pr review` — AI findings anchored to real diff lines, submitted as a
  genuine GitHub review rather than terminal output
- `ggh issue` — list, view, create, close, reopen, comment, and `develop` to
  branch from an issue
- `ggh run` — workflow runs, with AI triage of the failing job's log
- `ggh repo` — view, fork, create, set-default
- `ggh stack` — stacked branches built on the `gh-merge-base` pointers ggh
  already recorded: `list`, `next`, `on`, `restack`, `submit`, `checkout`
- `ggh changelog` — keeps the release notes it used to discard
- `ggh api` — passthrough escape hatch to `gh api`
- Claude Code and Ollama providers; the local one is last in the chain, so
  running out of credits everywhere still leaves something that answers
- `--json` on 13 commands, `--dry-run` on 12, plus `--quiet`, `--no-input`,
  and `-R/--repo`
- Layered configuration: flags > `GGH_*` environment > project `.ggh.json` >
  user file > defaults, with `ggh config list` naming the winning layer
- Disk cache for GitHub responses, and `ggh config cache-clear`

### Changed

- **stdout is now data and stderr is everything else.** `ggh log | grep` no
  longer matches its own banner, and redirecting stdout no longer hides errors
- Shell completions are generated from the command tree instead of maintained by
  hand in three scripts
- `checks --watch` backs off from 5s to 30s and stops at `--timeout`
- Aliases: `st` now means `status`; stash moved to `sh`, stack took `stk`
- Dropped `@clack/prompts`; the output layer is now first-party

### Fixed

- Ctrl-C during AI generation did nothing at all. It now exits 130, kills the
  provider subprocess, and restores the cursor
- `ggh add <file>` searched GitHub and cloned a stranger's repository, because
  `add` was an alias of `clone`. It now falls through to `git add`
- Interactive prompts silently auto-answered without a TTY, so `ggh resolve` in
  a script discarded the incoming side of every conflict and reported success
- `ggh clone --fast` prompted for a clone mode anyway, discarding the flag
- `ggh commit --pr` described the wrong changes, building the body from an index
  its own commit had just emptied
- `getCurrentBranch` reported `HEAD` in a repository with no commits, tripping
  the detached-HEAD guards on a first push
- Eight commands reported failures and exited 0
- Secret redaction missed Slack, Google, GitLab, npm, and fine-grained GitHub
  tokens, JWTs, database URLs, and unquoted assignments

## 0.1.0

Initial release.
