/**
 * GitHub secret-scanning push protection: recognises the remote's rejection
 * and extracts what it reports.
 *
 * GitHub's wording and layout change over time (GH009, GH013 rule
 * violations, AI-detected generic secrets), so parsing is best effort. A
 * rejection that is recognised but not parsed still classifies, and the raw
 * remote lines are always kept.
 */

import { safeHumanText } from "../../utils/output.ts";

export interface PushProtectionFinding {
  secretType?: string;
  commit?: string;
  path?: string;
  line?: number;
}

export interface PushProtectionDetails {
  findings: PushProtectionFinding[];
  /** GitHub bypass/unblock pages. A person's decision, never a default next step. */
  bypassUrls: string[];
  /** Remote lines as GitHub sent them, without the `remote:` prefix. */
  remoteLines: string[];
}

const MAX_REMOTE_LINES = 200;
const PRE_SIGNAL_CONTEXT_LINES = 20;
const MAX_REMOTE_LINE_LENGTH = 4096;
const MAX_SCAN_BYTES = 16 * 1024 * 1024;
const MAX_FINDINGS = 200;
const MAX_BYPASS_URLS = 50;

function hasPushProtectionSignal(line: string): boolean {
  if (/push cannot contain secrets|secret[- ]scanning|push[- ]protection/i.test(line)) return true;
  const gh009 = /GH009\b/i.exec(line);
  return gh009 !== null && /secret/i.test(line.slice(gh009.index + gh009[0].length));
}

/**
 * Streams `remote:` lines in a single linear pass over the bounded tail of stderr so
 * normal push progress lines cannot hide later GitHub diagnostic lines.
 */
function scanRemoteLines(stderr: string, visitor: (line: string) => boolean | void): void {
  let pos = 0;
  if (stderr.length > MAX_SCAN_BYTES) {
    pos = stderr.length - MAX_SCAN_BYTES;
    while (pos < stderr.length) {
      const code = stderr.charCodeAt(pos);
      if (code === 10 || code === 13) {
        pos = code === 13 && stderr.charCodeAt(pos + 1) === 10 ? pos + 2 : pos + 1;
        break;
      }
      pos++;
    }
  }
  while (pos <= stderr.length) {
    let end = pos;
    while (end < stderr.length) {
      const code = stderr.charCodeAt(end);
      if (code === 10 || code === 13) break;
      end++;
    }
    const rawLine = end - pos > MAX_REMOTE_LINE_LENGTH
      ? stderr.slice(pos, pos + MAX_REMOTE_LINE_LENGTH)
      : stderr.slice(pos, end);
    if (rawLine.includes("remote:")) {
      // Remote text has no authority over the terminal or the JSON consumer.
      const clean = safeHumanText(rawLine);
      if (clean.startsWith("remote:")) {
        const rest = clean.charAt(7) === " " || clean.charAt(7) === "\t" ? clean.slice(8) : clean.slice(7);
        if (visitor(rest.trimEnd()) === false) break;
      }
    }
    if (end >= stderr.length) break;
    pos = stderr.charCodeAt(end) === 13 && stderr.charCodeAt(end + 1) === 10 ? end + 2 : end + 1;
  }
}

function isHeaderDash(ch: string): boolean {
  return ch === "—" || ch === "–" || ch === "-";
}

function parseSecretTypeHeader(text: string): string | undefined {
  let start = 0;
  while (start < text.length && isHeaderDash(text.charAt(start))) start++;
  if (start < 2) return undefined;
  let end = text.length;
  while (end > start && isHeaderDash(text.charAt(end - 1))) end--;
  if (text.length - end < 2) return undefined;
  const middle = text.slice(start, end).trim();
  if (!middle) return undefined;
  const first = middle.charAt(0);
  const last = middle.charAt(middle.length - 1);
  if (first === "—" || first === "–" || last === "—" || last === "–") return undefined;
  return middle;
}

function parsePathAndLine(value: string): { path: string; line?: number } {
  const colon = value.lastIndexOf(":");
  if (colon <= 0) return { path: value };
  const candidatePath = value.slice(0, colon);
  const candidateLine = value.slice(colon + 1);
  if (candidatePath.trimEnd() !== candidatePath || !/^\d+$/.test(candidateLine)) {
    return { path: value };
  }
  const line = Number(candidateLine);
  return Number.isSafeInteger(line) && line > 0 ? { path: candidatePath, line } : { path: candidatePath };
}

/** Only `remote:` lines count: a local hook cannot impersonate GitHub's verdict. */
export function isPushProtectionRejection(stderr: string): boolean {
  let detected = false;
  scanRemoteLines(stderr, (line) => {
    if (hasPushProtectionSignal(line)) {
      detected = true;
      return false;
    }
    return undefined;
  });
  return detected;
}

export function parsePushProtection(stderr: string): PushProtectionDetails | undefined {
  let foundSignal = false;
  let preSignalOverflowed = false;
  let keptLines: string[] = [];
  const findings: PushProtectionFinding[] = [];
  const bypassUrls: string[] = [];
  let secretType: string | undefined;
  let current: PushProtectionFinding | undefined;
  let bypassNext = false;
  const start = (seed: PushProtectionFinding = {}): PushProtectionFinding | undefined => {
    if (findings.length >= MAX_FINDINGS) return undefined;
    const finding: PushProtectionFinding = { ...(secretType ? { secretType } : {}), ...seed };
    findings.push(finding);
    return finding;
  };

  scanRemoteLines(stderr, (raw) => {
    if (!foundSignal) {
      if (hasPushProtectionSignal(raw)) {
        foundSignal = true;
        if (preSignalOverflowed && keptLines.length > PRE_SIGNAL_CONTEXT_LINES) {
          keptLines = keptLines.slice(-PRE_SIGNAL_CONTEXT_LINES);
        }
        if (keptLines.length < MAX_REMOTE_LINES) keptLines.push(raw);
      } else if (keptLines.length < MAX_REMOTE_LINES) {
        keptLines.push(raw);
      } else {
        preSignalOverflowed = true;
        keptLines = keptLines.slice(-(PRE_SIGNAL_CONTEXT_LINES - 1));
        keptLines.push(raw);
      }
    } else if (keptLines.length < MAX_REMOTE_LINES) {
      keptLines.push(raw);
    }

    const text = raw.trim();
    // "—— GitHub Personal Access Token ——————" opens a block for one secret type.
    const header = parseSecretTypeHeader(text);
    if (header) {
      secretType = header;
      current = undefined;
      bypassNext = false;
      return;
    }
    const field = /^(?:-\s*)?(commit|path|line|secret type)\s*:\s*(\S.*)$/i.exec(text);
    if (field?.[1] && field[2]) {
      const key = field[1].toLowerCase();
      const value = field[2].trim();
      if (key === "commit") {
        current = /^[0-9a-f]{7,64}$/i.test(value) ? start({ commit: value }) : undefined;
      } else if (key === "path") {
        if (!current || current.path !== undefined) current = start(current?.commit ? { commit: current.commit } : {});
        if (current) {
          const located = parsePathAndLine(value);
          current.path = located.path;
          if (located.line !== undefined) current.line = located.line;
        }
      } else if (key === "line") {
        current ??= start();
        const line = Number.parseInt(value, 10);
        if (current && Number.isSafeInteger(line) && line > 0) current.line = line;
      } else {
        current ??= start();
        if (current) current.secretType = value;
      }
      return;
    }
    const urls = text.match(/https?:\/\/\S+/g) ?? [];
    for (const url of urls) {
      if ((bypassNext || /unblock-secret|\/bypass/i.test(url)) && !bypassUrls.includes(url) && bypassUrls.length < MAX_BYPASS_URLS) {
        bypassUrls.push(url);
      }
    }
    // "follow this URL to allow the secret." precedes the URL on its own line.
    if (urls.length) bypassNext = false;
    else if (/allow the secret|bypass/i.test(text)) bypassNext = true;
    else if (text) bypassNext = false;
  });

  if (!foundSignal) return undefined;
  return { findings: findings.filter((finding) => Object.keys(finding).length > 0), bypassUrls, remoteLines: keptLines };
}

function describeFinding(finding: PushProtectionFinding): string {
  const where = finding.path ? `${finding.path}${finding.line !== undefined ? `:${finding.line}` : ""}` : undefined;
  return [finding.secretType ?? "Secret", where ? `at ${where}` : undefined, finding.commit ? `in commit ${finding.commit.slice(0, 12)}` : undefined]
    .filter(Boolean)
    .join(" ");
}

export function pushProtectionMessage(details: PushProtectionDetails): string {
  const found = details.findings.length
    ? details.findings.map((finding) => `  - ${describeFinding(finding)}`).join("\n")
    : "  GitHub did not report the locations in a recognised format; read its remote output.";
  return [
    "Push blocked by GitHub push protection: a secret was detected in the commits being pushed. The remote branch was not updated.",
    found,
    "Next steps:",
    "  1. Remove the secret from every listed commit. Those commits are unpublished, so rewrite them: edit the file and run `git commit --amend` when it is in the latest commit, or `git rebase -i <commit>~1` and mark each listed commit `edit`.",
    "  2. Rotate the secret if it is real. It is in local history and may have been copied elsewhere.",
    "  3. Push again once no commit in the push contains it. Retrying the same commits will be blocked again.",
  ].join("\n");
}

/** Human-only note. Bypassing is a person's judgement call, not a fix. */
export function pushProtectionBypassNote(details: PushProtectionDetails): string | undefined {
  if (!details.bypassUrls.length) return undefined;
  return `If a person decides this is a false positive or an accepted risk, GitHub offers a bypass page. That is their decision, not a next step:\n${details.bypassUrls.map((url) => `  ${url}`).join("\n")}`;
}

export class PushProtectionError extends Error {
  readonly details: PushProtectionDetails;

  constructor(details: PushProtectionDetails, options?: { cause?: unknown }) {
    super(pushProtectionMessage(details), options);
    this.name = "PushProtectionError";
    this.details = details;
  }
}
