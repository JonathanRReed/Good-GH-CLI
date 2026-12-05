/**
 * GitHub transport: gh wrappers, auth, pagination, caching helpers, and URL builders. Leaf module.
 */

import { run, type RunOptions, type RunResult } from "../../utils/exec.ts";
import { getFlags, isNonInteractive } from "../runtime.ts";


export interface GitHubAccount {
  authenticated: boolean;
  login?: string;
  host?: string;
  protocol?: "https" | "ssh";
  /** True when the `gh` binary itself is missing from PATH (distinct from being logged out). */
  notInstalled?: boolean;
  /** gh could not reach the host to check the token; gh's own error text. Distinct from being logged out. */
  unreachable?: string;
}


export interface ParsedRepoName {
  host: string;
  nameWithOwner: string;
  toString(): string;
}


export type GitHubErrorKind =
  | "not_installed"
  | "not_authenticated"
  | "not_found"
  | "forbidden"
  | "precondition_failed"
  | "rate_limit"
  | "network"
  | "unknown";


export class GitHubError extends Error {
  readonly kind: GitHubErrorKind;
  /** Seconds until a rate limit resets, when GitHub reported it. */
  readonly retryAfterSeconds?: number;
  constructor(kind: GitHubErrorKind, message: string, options: { retryAfterSeconds?: number } = {}) {
    super(message);
    this.name = "GitHubError";
    this.kind = kind;
    if (options.retryAfterSeconds !== undefined) this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

function isMissingBinary(err: unknown): boolean {
  return (err as { code?: string })?.code === "ENOENT";
}

function extractText(err: unknown): string {
  const captured = typeof err === "object" && err !== null && ("stdout" in err || "stderr" in err);
  return [
    (err as { stdout?: string })?.stdout,
    (err as { stderr?: string })?.stderr,
    err instanceof Error ? err.message : captured ? "" : String(err),
  ]
    .filter((s): s is string => Boolean(s && s.trim()))
    .join("\n");
}

/** GraphQL `errors[]` from any JSON document in gh output, so raw response bodies never reach messages. */
function graphqlErrors(text: string): Array<{ type?: string; message: string }> {
  const errors: Array<{ type?: string; message: string }> = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const list = typeof parsed === "object" && parsed !== null && "errors" in parsed ? (parsed as { errors: unknown }).errors : undefined;
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (typeof item !== "object" || item === null) continue;
        const { type, message } = item as { type?: unknown; message?: unknown };
        if (typeof message === "string") errors.push({ ...(typeof type === "string" ? { type } : {}), message });
      }
    } catch { /* not a JSON document */ }
  }
  return errors;
}

/** Drops JSON documents and gh's duplicated prefixes, keeping gh's own words. */
function readableDetail(text: string): string {
  return text.split("\n").map(line => line.trim())
    .filter(line => line && !line.startsWith("{") && !line.startsWith("["))
    .map(line => line.replace(/^gh:\s*/, "").replace(/^GraphQL:\s*/, "").replace(/\s*\([A-Za-z0-9_.]+\)$/, ""))
    .filter((line, index, lines) => lines.indexOf(line) === index)
    .join(" ").slice(0, 200);
}

function retryAfter(text: string): number | undefined {
  const header = /retry-after:\s*(\d+)/i.exec(text);
  if (header?.[1]) return Number(header[1]);
  const reset = /x-ratelimit-reset:\s*(\d{9,})/i.exec(text);
  if (reset?.[1]) return Math.max(0, Number(reset[1]) - Math.floor(Date.now() / 1000));
  return undefined;
}

/** gh output that describes a failed connection rather than a GitHub answer. */
const NETWORK_ERROR = /dial tcp|proxyconnect|connection refused|connection reset|could not resolve host|no such host|i\/o timeout|tls handshake timeout|network is unreachable|context deadline exceeded|error connecting to|timed out|econnrefused|econnreset|enotfound|etimedout|eai_again/i;

export function classifyGitHubError(err: unknown, context = ""): GitHubError {
  if (err instanceof GitHubError) return err;
  if (isMissingBinary(err)) {
    return new GitHubError(
      "not_installed",
      "GitHub CLI (`gh`) is not installed. Install it from https://cli.github.com.",
    );
  }
  const extracted = extractText(err);
  const gql = graphqlErrors(extracted);
  const gqlTypes = new Set(gql.map(error => error.type));
  const gqlMessage = [...new Set(gql.map(error => error.message))].join("; ").slice(0, 200);
  const detail = gqlMessage || readableDetail(extracted);
  const text = extracted.toLowerCase();
  const prefixed = (fallback: string) => context ? `${context}: ${detail || fallback}` : detail || fallback;
  if (!gql.length && NETWORK_ERROR.test(text)) {
    return new GitHubError("network", `Could not reach GitHub: ${detail || "connection failed"}. Check the network or proxy, then retry.`);
  }
  if (
    /not logged|not authenticated|not signed in|please run:?\s*gh auth login|no oauth token|you are not logged|unauthorized|authentication failed|bad credentials|http 401\b/i.test(
      text,
    )
  ) {
    return new GitHubError("not_authenticated", "GitHub CLI is not authenticated. Run `gh auth login`.");
  }
  if (gqlTypes.has("RATE_LIMITED") || /rate limit|too many requests|\bhttp 429\b/.test(text)) {
    const seconds = retryAfter(extracted);
    return new GitHubError("rate_limit", `GitHub API rate limit reached${seconds === undefined ? "" : `; retry in ${seconds}s`}. Wait, then retry.`, seconds === undefined ? {} : { retryAfterSeconds: seconds });
  }
  if (gqlTypes.has("NOT_FOUND") || /http 404|404: not found|404 not found|not found|could not resolve to a/.test(text)) {
    return new GitHubError(
      "not_found",
      detail ? prefixed("not found") : context ? `${context} not found.` : "GitHub resource not found.",
    );
  }
  if (gqlTypes.has("FORBIDDEN") || gqlTypes.has("INSUFFICIENT_SCOPES") || /\bhttp 403\b|forbidden|resource not accessible|saml enforcement/.test(text)) {
    return new GitHubError(
      "forbidden",
      detail ? prefixed("forbidden") : context ? `${context} forbidden.` : "Permission denied by GitHub.",
    );
  }
  return new GitHubError(
    "unknown",
    context ? `${context} failed: ${detail}` : `GitHub CLI error: ${detail}`,
  );
}

/** Recognizes validation responses that confirm a write was rejected. */
export function classifyGitHubMutationError(err: unknown, context: string, field?: string): GitHubError {
  const { stdout = "", stderr = "" } = (err ?? {}) as Partial<RunResult>;
  const httpRejection = /^gh: [^\r\n]*\(HTTP (?:400|422)\)\r?$/m.test(stderr);
  if (httpRejection || field) {
    let response: { data?: Record<string, unknown> | null; errors?: unknown; message?: unknown } = {};
    try { response = JSON.parse(stdout) ?? {}; } catch { /* Keep the status even if the body is unavailable. */ }
    if (httpRejection) {
      const errors = Array.isArray(response.errors) ? response.errors.filter((error): error is string => typeof error === "string") : [];
      const detail = errors.join(" ") || (typeof response.message === "string" ? response.message : readableDetail(stderr));
      return new GitHubError("precondition_failed", `GitHub rejected the ${context}. ${detail.slice(0, 200)}`);
    }
    if (field && (response.data == null || response.data[field] === null)) {
      const errors = graphqlErrors(stdout);
      if (errors.length && errors.every(error => error.type === "UNPROCESSABLE" || error.type === "VALIDATION_FAILED")) {
        const detail = errors.map(error => error.message).join(" ").slice(0, 200);
        return new GitHubError("precondition_failed", `GitHub rejected the ${context}. ${detail}`);
      }
    }
  }
  return classifyGitHubError(err, context);
}

/**
 * For `reject: false` reads: true on success, false when GitHub says the target
 * does not exist, and throws every other classified failure (network, auth...).
 */
export function foundOrThrow(result: RunResult, context: string): boolean {
  if (result.exitCode === 0) return true;
  const error = classifyGitHubError(result, context);
  // A missing repository is not a missing target; keep gh's words for it.
  if (error.kind === "not_found" && !/to a repository with/i.test(error.message)) return false;
  throw error;
}

let cachedHost: string | undefined;


export function getActiveHost(): string {
  return process.env.GH_HOST || cachedHost || "github.com";
}


export interface RepoRef {
  host: string;
  owner: string;
  repo: string;
  nameWithOwner: string;
  repoArg: string;
}

/** Parse every invocation independently; a server may change targets between calls. */
export function parseRepoFlag(repo = getFlags().repo ?? process.env.GH_REPO): RepoRef | null {
  if (repo === undefined) return null;
  let value = repo.trim();
  if (value.startsWith("https://")) {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) throw new Error("Invalid --repo URL.");
    value = `${url.host}${url.pathname}`;
  }
  const parts = trimRepositorySuffix(value).split("/");
  const explicitHost = parts.length === 3;
  const host = explicitHost ? parts.shift()! : getActiveHost();
  const [owner, name] = parts;
  if (parts.length !== 2 || !owner || !name ||
      !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(owner) ||
      !/^[A-Za-z0-9_.-]+$/.test(name) || name === "." || name === ".." ||
      !/^[A-Za-z0-9][A-Za-z0-9.-]*(?::[0-9]+)?$/.test(host)) {
    throw new Error("Invalid --repo. Use [HOST/]OWNER/REPO or an HTTPS repository URL.");
  }
  const normalizedHost = host.toLowerCase();
  const nameWithOwner = `${owner}/${name}`;
  return {
    host: normalizedHost, owner, repo: name, nameWithOwner,
    repoArg: explicitHost || normalizedHost !== "github.com" ? `${normalizedHost}/${nameWithOwner}` : nameWithOwner,
  };
}

/** Remote-only operations do not require a local checkout when a target is explicit. */
export async function requireGitHubRepo(): Promise<boolean> {
  if (parseRepoFlag()) return true;
  const { isGitRepo } = await import("../git.ts");
  if (await isGitRepo()) return true;
  const { fail } = await import("../../utils/ui.ts");
  fail("Not in a GitHub repository; pass -R owner/repo.", { code: "invalid_arguments" });
  return false;
}

function mergeEnv(options?: RunOptions): NodeJS.ProcessEnv | undefined {
  const base: NodeJS.ProcessEnv = options?.env ? { ...options.env } : {};
  if (isNonInteractive() && base.GH_PROMPT_DISABLED === undefined) {
    base.GH_PROMPT_DISABLED = "1";
  }
  if (!base.GH_HOST) {
    const host = getActiveHost();
    if (host !== "github.com") base.GH_HOST = host;
  }
  return Object.keys(base).length > 0 ? base : undefined;
}

/** Appends `-R owner/name` when the user targeted another repository. */


export function withRepo(args: string[]): string[] {
  const parsed = parseRepoFlag();
  return parsed ? [...args, "--repo", parsed.repoArg] : args;
}

/** Run a `gh` command that supports the inherited `-R` flag. */


export async function gh(args: string[], options: RunOptions = {}): Promise<RunResult> {
  return run("gh", withRepo(args), { ...options, env: mergeEnv(options) });
}

/** Run a `gh` command that does not support `-R` (auth, search, gist, notifications). */


export async function ghGlobal(args: string[], options: RunOptions = {}): Promise<RunResult> {
  return run("gh", args, { ...options, env: mergeEnv(options) });
}

/** Builds a `gh` request whose long-form text is read from stdin. */
export function stdinTextRequest(
  args: string[],
  flag: "--body-file" | "--notes-file",
  input: string,
): { args: string[]; input: string } {
  return { args: [...args, flag, "-"], input };
}

/** Run `gh api` with `GH_REPO` and `GH_HOST` set when `-R` is used. */


export async function ghApi(args: string[], options: RunOptions = {}): Promise<RunResult> {
  const parsed = parseRepoFlag();
  const extra: NodeJS.ProcessEnv = {};
  if (isNonInteractive() && options.env?.GH_PROMPT_DISABLED === undefined) {
    extra.GH_PROMPT_DISABLED = "1";
  }
  if (parsed) {
    extra.GH_REPO = parsed.nameWithOwner;
    extra.GH_HOST = parsed.host;
  } else {
    const host = getActiveHost();
    if (host !== "github.com") extra.GH_HOST = host;
  }
  return run("gh", ["api", ...args], { ...options, env: { ...options.env, ...extra } });
}

/**
 * Paginates a user-scoped `gh api` endpoint (no `GH_REPO`) by following page
 * parameters until exhausted. Uses `--paginate` under the hood and
 * concatenates JSON arrays. Non-array responses are returned as-is.
 * Respects `maxPages` to avoid unbounded fetches.
 */
export async function paginateGhGlobal<T = unknown>(
  endpoint: string,
  options: { perPage?: number; maxPages?: number; params?: string[] } = {},
): Promise<T[]> {
  return paginateGhEndpoint<T>(endpoint, options, true);
}

async function paginateGhEndpoint<T>(
  endpoint: string,
  options: { perPage?: number; maxPages?: number; params?: string[] },
  global: boolean,
): Promise<T[]> {
  const perPage = options.perPage ?? 100;
  const maxPages = options.maxPages ?? 20;
  const params = options.params ?? [];
  const results: T[] = [];

  for (let page = 1; page <= maxPages; page++) {
    const separator = endpoint.includes("?") ? "&" : "?";
    const url = `${endpoint}${separator}per_page=${perPage}&page=${page}`;
    const { stdout } = global
      ? await ghGlobal(["api", url, ...params])
      : await ghApi([url, ...params]);
    let batch: T[];
    try {
      const parsed = JSON.parse(stdout);
      batch = Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      throw new Error(`GitHub returned invalid JSON for page ${page}; results are incomplete.`);
    }
    if (batch.length === 0) break;
    results.push(...batch);
    if (batch.length < perPage) break; // last page
  }

  return results;
}

/** Direct passthrough to `gh api` for the `ggh api` escape hatch. */


export async function ghApiPassthrough(endpoint: string[], cwd = process.cwd()): Promise<number> {
  const result = await ghApi(endpoint, { cwd, stdio: "inherit", reject: false });
  return result.exitCode;
}

/**
 * Probes GitHub CLI auth status using `gh auth status --json hosts`.
 * The detected host is cached so subsequent `gh` invocations can set `GH_HOST`.
 */

const authCache = new Map<string, { at: number; result: Promise<GitHubAccount> }>();

export async function getGitHubAuthStatus(host = getActiveHost(), refresh = false, timeoutMs?: number): Promise<GitHubAccount> {
  const key = host || "github.com";
  const hit = authCache.get(key);
  if (!refresh && hit && Date.now() - hit.at < 5_000) return hit.result;
  const result = fetchAuthStatus(key, timeoutMs);
  authCache.set(key, { at: Date.now(), result });
  return result;
}

async function fetchAuthStatus(host: string, timeoutMs?: number): Promise<GitHubAccount> {
  const args = ["auth", "status", "--json", "hosts"];
  args.push("--hostname", host || "github.com");
  const deadline = timeoutMs === undefined ? undefined : performance.now() + timeoutMs;
  const remaining = () => (deadline === undefined ? undefined : Math.max(0, deadline - performance.now()));
  if (timeoutMs !== undefined && timeoutMs <= 0) return { authenticated: false, host, unreachable: "gh auth status timed out" };
  let failure: string;
  try {
    const { stdout, stderr, exitCode } = await ghGlobal(args, { reject: false, ...(timeoutMs === undefined ? {} : { timeoutMs: Math.max(1, Math.ceil(timeoutMs)) }) });
    failure = stderr.trim();
    if (stdout && stdout.trim()) {
      const parsed = JSON.parse(stdout);
      const hostsObj = parsed?.hosts;
      if (hostsObj && typeof hostsObj === "object") {
        const hostKey = host || "github.com";
        const accounts = hostsObj[hostKey];
        const accountList = (Array.isArray(accounts) ? accounts : accounts ? [accounts] : []).filter(
          (acc: unknown): acc is Record<string, unknown> => typeof acc === "object" && acc !== null,
        );
        if (accountList.length > 0) {
          const activeAccount =
            accountList.find((acc) => acc.active === true) ?? accountList[0];
          if (!activeAccount) return { authenticated: false };
          const isAuthenticated = activeAccount.state === "success";
          const finalHost = String(activeAccount.host || hostKey || host || "github.com");
          cachedHost = finalHost;
          // gh reports state "error" or "timeout" when the API check itself failed, such as offline or behind a dead proxy.
          const checkError = typeof activeAccount.error === "string" ? activeAccount.error.trim() : "";
          const unreachable = activeAccount.state === "timeout" || (activeAccount.state === "error" && !/\b401\b|bad credentials|invalid|expired|revoked/i.test(checkError));
          return {
            authenticated: isAuthenticated,
            ...(unreachable ? { unreachable: checkError || `gh auth status reported ${String(activeAccount.state)}.` } : {}),
            login: typeof activeAccount.login === "string" ? activeAccount.login : undefined,
            host: finalHost,
            protocol: activeAccount.gitProtocol === "ssh" ? "ssh" : "https",
          };
        }
      }
    }
    if (exitCode !== 0 && /unknown flag: --json|unknown shorthand flag.*json|flag provided but not defined.*json/i.test(stderr)) {
      const apiBudget = remaining();
      if (apiBudget !== undefined && apiBudget <= 0) return { authenticated: false, host, unreachable: "gh auth status timed out" };
      const { stdout: login } = await ghGlobal(["api", "user", "--hostname", host, "--jq", ".login"], apiBudget === undefined ? {} : { timeoutMs: Math.max(1, Math.ceil(apiBudget)) });
      if (/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(login.trim())) {
        let protocol: "https" | "ssh" = "https";
        const configBudget = remaining();
        if (configBudget === undefined || configBudget > 0) {
          const config = await ghGlobal(["config", "get", "git_protocol", "--host", host], { reject: false, ...(configBudget === undefined ? {} : { timeoutMs: Math.max(1, Math.ceil(configBudget)) }) });
          if (config.exitCode === 0 && config.stdout.trim() === "ssh") protocol = "ssh";
        }
        cachedHost = host;
        return { authenticated: true, login: login.trim(), host, protocol };
      }
    }
  } catch (err) {
    if (isMissingBinary(err)) {
      return { authenticated: false, notInstalled: true };
    }
    failure = extractText(err);
  }
  return { authenticated: false, host, ...(NETWORK_ERROR.test(failure) ? { unreachable: readableDetail(failure) } : {}) };
}

/**
 * Checks GitHub auth and calls `fail()` with a helpful message if not
 * authenticated. Returns `true` when safe to proceed. Replaces 12 copies of
 * the same guard across command files.
 */


export async function requireAuth(timeoutMs?: number): Promise<boolean> {
  const auth = await getGitHubAuthStatus(parseRepoFlag()?.host ?? getActiveHost(), false, timeoutMs);
  if (auth.authenticated) return true;
  const { fail } = await import("../../utils/ui.ts");
  if (auth.unreachable) {
    fail(`Could not reach GitHub to check authentication: ${auth.unreachable.slice(0, 200)}. Check the network or proxy, then retry.`, { code: "network" });
    return false;
  }
  fail(
    auth.notInstalled
      ? "GitHub CLI (`gh`) is not installed. Install it from https://cli.github.com."
      : "GitHub CLI is not authenticated. Run `gh auth login`.",
    { code: auth.notInstalled ? "provider_unavailable" : "authentication_required" },
  );
  return false;
}


export function clampLimit(n: number, max = 1000, defaultValue = 30): number {
  const parsed = Number.isFinite(n) ? n : Number.parseInt(String(n), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return defaultValue;
  return Math.min(parsed, max);
}

/**
 * Normalizes input (e.g. 'owner/repo', 'repo', full URL) into a cloneable URL.
 * For a bare owner/repo shorthand the host is taken from the active auth host.
 */


export function normalizeCloneUrl(
  input: string,
  preferredProtocol: "https" | "ssh" = "https",
  host = getActiveHost(),
): string {
  const trimmed = input?.trim() ?? "";
  if (!trimmed) return "";

  if (
    trimmed.startsWith("git@") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("http://") ||
    trimmed.startsWith("ssh://") ||
    trimmed.startsWith("git://")
  ) {
    return trimmed;
  }

  if (trimmed.includes("/")) {
    const clean = trimRepositorySuffix(trimmed);
    if (preferredProtocol === "ssh") {
      return `git@${host}:${clean}.git`;
    }
    return `https://${host}/${clean}.git`;
  }

  return trimmed;
}


export function trimRepositorySuffix(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  if (end >= 4 && value.slice(end - 4, end) === ".git") end -= 4;
  return value.slice(0, end);
}

/**
 * Parses a GitHub `owner/repo` identifier out of any common remote URL shape.
 * For github.com the legacy string is returned; for other hosts an object with
 * `host` and `nameWithOwner` is returned so GHES remotes keep their hostname.
 */


export function parseGitHubRepositoryNameWithOwnerFromRemoteUrl(
  url: string | null,
): string | ParsedRepoName | null {
  const trimmed = url?.trim() ?? "";
  if (trimmed.length === 0) return null;
  if (trimmed.includes("://")) {
    try {
      const parsed = new URL(trimmed);
      const sshUser = parsed.protocol === "ssh:" && parsed.username === "git" && !parsed.password;
      if ((parsed.username || parsed.password) && !sshUser || parsed.search || parsed.hash) return null;
    } catch { return null; }
  }

  const match = new RegExp(
    "^(?:git@([^:\\s]+):|ssh://git@([^/\\s:]+)(?::\\d+)?/|https?://([^/\\s:]+)/|git://([^/\\s:]+)/)([^/\\s]+/[^/\\s]+?)(?:\\.git)?/?$",
    "i",
  ).exec(trimmed);
  if (!match) return null;

  const host = match[1] || match[2] || match[3] || match[4] || "github.com";
  const rawName = match[5];
  if (!rawName) return null;
  const nameWithOwner = rawName.trim().replace(/\.git$/, "").replace(/\/+$/, "");
  if (nameWithOwner.length === 0) return null;
  try { parseRepoFlag(`${host}/${nameWithOwner}`); }
  catch { return null; }

  if (host === "github.com") return nameWithOwner;
  return { host, nameWithOwner, toString: () => `${host}/${nameWithOwner}` };
}


export function getPullRequestUrl(nameWithOwner: string, number: number, host = getActiveHost()): string {
  return `https://${host}/${nameWithOwner}/pull/${number}`;
}


export function getIssueUrl(nameWithOwner: string, number: number, host = getActiveHost()): string {
  return `https://${host}/${nameWithOwner}/issues/${number}`;
}

/* ------------------------------------------------------------------ *
 * Repositories
 * ------------------------------------------------------------------ */


export async function getCurrentRepositoryNameWithOwner(cwd = process.cwd()): Promise<string | null> {
  const parsed = parseRepoFlag();
  if (parsed) return parsed.nameWithOwner;
  try {
    const { stdout } = await ghGlobal(["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"], {
      cwd,
      reject: false,
    });
    return stdout.trim() || null;
  } catch (err) {
    throw classifyGitHubError(err, "current repository");
  }
}
