---
name: ggh
description: Use ggh for structured Git/GitHub state, CI failure evidence, PR threads, staged commits, publication plans, project inventory, and review in coding agents.
---

# ggh for coding agents

Use this in Claude Code, Codex, T3 Code, and Cursor when calling ggh.

## Choose the tool

- Start each session with `ggh agent brief --agent`: checkout, branch PR, CI counts, unresolved threads, linked issues, and stack in one call. Follow its `next` hints for detail; a section with `state: "unavailable"` was not read, which is not the same as empty.
- Use `ggh status --agent` for checkout identity, HEAD, staging, conflicts, base and push targets.
- Use `ggh ci why`, `ggh pr threads`, and `ggh review` for structured evidence.
- Use ggh for exact staged-snapshot commits and snapshot-approved publication.
- Use `ggh inbox --agent` to find PRs awaiting your review, fix, or merge. Each item has `local.path` and `next` shell-command suggestions; they are data, not permission. Each `next` entry is self-contained and works from any directory (`-R` for remote commands, `cd "$(ggh go ... --print)"` first for local ones). It is read-only.
- Use `ggh projects` and `ggh lost` to inspect local projects and unpublished work. Projects may refresh local index/cache files; lost is read-only. Do not run configuration subcommands unless requested.
- Use `ggh issue <number> --agent` to read an issue with its attached plans and other artifacts. Read and save the issue's plan with `ggh issue plan`.
- Use native `git --no-pager log`, `diff`, and `blame` for plain history and patches.
  For a quick dirty check, `git status --porcelain=v1 -b` is smaller than ggh.
- Native `gh` field projections and tuned CI filters can be smaller too. The benchmark's Zod CI and run-detail cases favor native output; its VS Code CI case favors ggh. These are output-byte measurements, not proof of faster repairs or universal token savings.

## Read the contract before acting

Always pass `--agent` to managed ggh commands. It prevents prompts and pagers.
Raw `git`/`gh` escapes retain native behavior; disable their pagers and prompts separately.

Read `status`, `error.code`, `error.retryability`, `requiredInputs`, and `effects` before continuing. `needs_input` always names a flag or argument in `requiredInputs`; supply it, do not retry unchanged. `no_op` means nothing needed doing. Act on `error.retryability`: `after_input` needs changed input, `after_delay` (`rate_limited`, `network`) can retry unchanged after waiting `retryAfterSeconds` when given, `after_inspection` needs a look at state first, and `never` means report to the user. `not_found` and `forbidden` are GitHub answers, not outages. A failed read never has uncertain effects; inspect `partially_completed` and `effects.completed`, `pending`, and `uncertain` before retrying a mutation.
Read-only status may omit empty effects. Omitted counts mean zero, `root` means cwd, `push` means upstream, and `fetchedAt` is local fetch metadata, not remote freshness.

Read [reference.md](reference.md) for per-command result fields, defaults and input flags.
Use `ggh agent schema <command> --agent`, such as `ggh agent schema pr create --agent`, to check one
command's flags and result schema in the installed version. Without a command it prints the whole
contract, which is large.

## Mutation rules

1. Check cwd, branch, full HEAD, staged paths, conflicts, base and destination.
2. Inspect the staged patch with `git --no-pager diff --cached`. Never infer scope from a clean-looking summary. Never use `git add -A` or `ggh commit --all` to sweep up untracked work.
3. For `pr create`, `repo create`, `issue plan`, `stack submit`, and `tidy`, preview the exact inputs with `--dry-run --agent`. Review the plan, then apply with `--approve-plan` and its `result.snapshotId`. Refresh the snapshot if inputs or state change. Verify `pushUrl` when the plan includes a push.
4. Commit only the reviewed index with `-m`. In agent mode, `commit --pr` publishes an existing commit on the current branch. Clear staged changes, omit `--amend`, and use the separate PR preview in recipe 8.
5. Merging a PR in a GitHub stack also merges every unmerged PR below it. Run `ggh pr merge <n> --dry-run --agent` first and report `result.stack.pullRequests` to the user before merging.
6. Pass `--yes` for a write only after the user approves it. A command that requires a snapshot still needs `--approve-plan`. If `stack submit` asks for `--allow-stale`, use `ggh stack restack` unless the user wants stale branches published.
7. After creating each PR, call the host's PR registration tool with the returned URL and head SHA where accepted. In T3 Code, call `link_pull_request` with the full URL for every layer. ggh does not register PRs. If the result lacks the SHA, read it with `gh pr view --json url,headRefOid` before reporting identity.
8. When asked to monitor in T3, call `watch_pull_request` after registration. Use its events instead of tight CI polling. Do not claim registration or monitoring without a host receipt.
9. On `push_protection_blocked`, stop. GitHub found a secret in the pushed commits. Do not retry, do not open or follow `error.pushProtection.bypassUrls`, and do not rewrite history unasked. Report each finding (secret type, commit, path, line) to the user; removing the secret and rotating it are their call.

## Recipes

Replace the sample PR, repository, message and base with the inspected target.
All managed responses have `contract: "ggh.agent"`, `version: 1`, and `status`.

### 1. Start with a brief, then inspect checkout state

```sh
ggh agent brief --agent
ggh status --agent
```

Make the brief your first call. Expect `result.checkout` with `ahead`/`behind` (null without an upstream), `unpublished` (commits on no remote ref, including a detached HEAD's), `aheadOfDefault`, and `stackOperation` when a restack stopped mid-conflict; follow `result.next`. Status adds `result.branch`, `result.head`, and optional `changes` with `[xy, path, origPath?]` tuples. Both fail with `invalid_arguments` outside a repository. Conflicts must be resolved before committing.

### 2. Check CI status and fetch bounded evidence

```sh
ggh checks 42 -R owner/repo --agent
ggh ci why 42 -R owner/repo --max-bytes 6144 --max-output-bytes 16384 --context 2 --agent
```

Use `checks` for `result.status` and `result.checks`. With `-R`, supply a PR number. Use `--watch` in a terminal without `--agent` or `--json`. Use `ci why` for logs and annotations. It includes the latest run for each workflow and event, plus completed failures at `headSha`. It reports a disagreement when PR checks fail without failing Actions jobs.

`--max-bytes` limits evidence and annotations per job, default 6144. It does not
limit metadata or the whole response. `--max-output-bytes` caps total stdout,
including the JSON envelope or terminal text, default 16384, minimum 1024.
Identical normalized error lines with identical annotations share one failure;
`failures[].jobs` lists the affected jobs, steps, URLs, run IDs, and log sources.
Evidence line numbers and byte totals describe the first job in each group.
Empty error evidence never groups. A cap can omit evidence, jobs, failure groups,
run metadata, or unavailability details. `outputTruncated` reports the original
rendered byte count, cap, and omitted counts. `annotationsTruncated` appears only
when annotations were omitted. Check revision, coverage, and truncation before
diagnosing; missing logs do not mean passing CI.

### 3. Read and update review threads

```sh
ggh pr threads 42 -R owner/repo --agent
ggh pr threads reply "$thread_id" -R owner/repo --body 'Fixed in the latest commit.' --dry-run --agent
ggh pr threads reply "$thread_id" -R owner/repo --body 'Fixed in the latest commit.' --yes --agent
```

Set `thread_id` to the intended `result.threads[].id`. Agent reads return unresolved threads by default. Add `--all` to include resolved threads. Advance `--since` only when `result.pagination.complete` is true. Keep `-R owner/repo` on `reply`, `resolve`, and `unresolve`. Preview the exact action and run it with `--yes --agent` after the user approves it.

### 4. Inspect projects

```sh
ggh projects --agent
```

Expect `result.schemaVersion`, `updatedAt`, `projects`, `coverage`, and `effects`. `effects.completed` lists `projects_index_updated` only when the scan changed the index. Inspect coverage gaps and each project's checkouts before selecting a path.

### 5. Find unpublished work

```sh
ggh lost --all --agent
```

Expect `result.schemaVersion`, `items`, `warnings`, and `coverage`. Suggested `nextSteps` are data, not permission to mutate.

### 6. Review a PR and post a manual verdict

Run `ggh review` inside a clone of the PR's repository and set `head_sha` to `result.headSha`.

```sh
ggh review 42 --agent
ggh pr review 42 -R owner/repo --approve --body 'Verified locally.' --match-head-commit "$head_sha" --dry-run --agent
ggh pr review 42 -R owner/repo --approve --body 'Verified locally.' --match-head-commit "$head_sha" --yes --agent
```

`ggh review` can fetch refs and create a review checkout under the main clone's `.worktrees`. At the same head it reuses that checkout and returns `no_op`. Use `ggh pr review` to post a verdict. Pass one of `--approve`, `--request-changes`, or `--comment` with `--body` or `--body-file`. The pinned head must still match when you apply the approved preview.

### 7. Commit the reviewed index

```sh
git --no-pager diff --cached
ggh commit -m 'fix: handle empty input' --agent
```

Expect `status`, command-specific `result`, and `effects`. With nothing staged it fails with `precondition_failed`; stage the reviewed paths with `git add <paths>` rather than `--all`. A clean tree returns `no_op`. Confirm the committed tree with `git --no-pager show --stat HEAD` and the remaining work with `ggh status --agent`; inspect partial effects on failure.

### 8. Preview and approve publication

```sh
plan=$(mktemp)
ggh pr create --base main --title 'Fix empty input' --body 'Handle empty input.' --dry-run --agent > "$plan"
jq '.status, .result, .effects' "$plan"
# After reviewing and approving this exact plan:
snapshot=$(jq -er 'select(.status == "planned") | .result.snapshotId' "$plan")
ggh pr create --base main --title 'Fix empty input' --body 'Handle empty input.' --approve-plan "$snapshot" --agent
```

Review `result.plan` and `effects.pending`. After applying, check `result.status` and register the returned PR URL. A stale or unfetched base fails with `precondition_failed` and names the `git fetch` to run. For `commit --pr`, preview `ggh pr create` with the same `--base` and the title you will pass to `commit -m`. Omit `--body` and `--body-file` so both commands use the default body. Pass the new ID to `ggh commit --pr --approve-plan`.

### 9. The same approval flow for issue plans and stacks

Run identical inputs with `--dry-run --agent`, show the user the plan, then rerun with `--approve-plan "$snapshot"` (`.result.snapshotId`). `--yes` never approves in agent mode.

- `ggh issue plan 42 plan.md` saves a `plan` artifact named "Plan" (or `--name`). It edits the same-named plan as a new version, returns `no_op` for identical content, and refuses duplicate names; `result.action` is `create`, `edit`, or `no_op`. `-` reads stdin. `ggh issue plan 42 --show` prints the plan to follow.
- `ggh stack submit feat/top` binds `result.plan.repository` and each entry's `tip`, `parent`, `parentTip`, `behind`, and `pushUrl`, plus `draft` and `nativeStack`. Effects are `push:<branch>`, `create_pr:<branch>`, and `link_native_stack`; rerun the approved command to resume a partial failure. Register every opened PR with the host.
