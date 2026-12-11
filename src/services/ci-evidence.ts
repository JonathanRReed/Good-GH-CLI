import { stripVTControlCharacters } from "node:util";

export interface EvidenceLine { line: number; text: string }
export interface Truncation { bytesTotal: number; bytesShown: number }

const errorPattern = /\b(?:error|fail(?:ed|ure)?|assert(?:ion)?|exception|fatal|panic)\b|Error\b|\bTS\d{4,}\b|\.[a-z]+:\d+(?::\d+)?/i;
const summaryPattern = /process completed with exit code|error command failed|ELIFECYCLE|\b(?:tests?|fixtures?|checks?) (?:have )?failed|\d+ failed|failed to render|^[\w &-]+: (?:failure|failed)\b|['"]failure['"] !=/i;

function hasOrderedMatch(text: string, first: RegExp, second: RegExp, minGap = 1): boolean {
  const start = first.exec(text);
  if (!start) return false;
  const offset = start.index + start[0].length + minGap;
  return offset < text.length && second.test(text.slice(offset));
}

function matchesErrorLine(text: string): boolean {
  return errorPattern.test(text) || hasOrderedMatch(text, /\bat\s+/i, /:\d+/, 1);
}

function matchesSummaryLine(text: string): boolean {
  return summaryPattern.test(text) ||
    hasOrderedMatch(text, /see\b/i, /\bstep\b/i, 1) ||
    hasOrderedMatch(text, /\bstep\b/i, /\b(?:details|logs?)\b/i, 1);
}

/** Keep the source line number, but remove gh's repeated job/step/timestamp prefix. */
export function logLines(log: string): EvidenceLine[] {
  return log.split(/\r?\n/).map((text, index) => ({
    line: index + 1,
    text: stripVTControlCharacters(text).replace(/\^\[\[[0-9;]*m/g, "").replace(/^[^\t]*\t[^\t]*\t/, "")
      .replace(/^\uFEFF?\d{4}-\d\d-\d\dT\S+\s?/, ""),
  }));
}

export function needsFullJobLog(log: string): boolean {
  const lines = logLines(log).map(line => line.text);
  const errors = lines.filter(line => matchesErrorLine(line) && !/^(?:##\[group\]Run |echo |if |['"](?:success|failure))/.test(line.trimStart()));
  return lines.join("\n").trim().length < 120 || errors.length === 0 ||
    errors.every(line => matchesSummaryLine(line)) ||
    lines.some(line => hasOrderedMatch(line, /see\b/i, /\bstep\b/i, 1) || hasOrderedMatch(line, /refer to\b/i, /\bstep\b/i, 1));
}

/** Ignore source positions and repeated prefixes when comparing failures across jobs. */
export function evidenceSignature(log: string): string {
  const errors = [...new Set(logLines(log).filter(line => matchesErrorLine(line.text)).map(line => line.text.trim()))].sort();
  return errors.length ? JSON.stringify(errors) : "";
}

/** Match first, add context second, then spend the byte budget on matches before context. */
export function extractEvidence(log: string, maxBytes: number, context: number): { evidence: EvidenceLine[]; truncated: Truncation } {
  const bytesTotal = Buffer.byteLength(log);
  if (maxBytes <= 0) {
    return { evidence: [], truncated: { bytesTotal, bytesShown: 0 } };
  }
  const lines = logLines(log);
  const matches = lines.filter(line => matchesErrorLine(line.text));
  const candidates = matches.length ? matches : lines.filter(line => line.text.trim());
  const selected = new Map<number, EvidenceLine>();
  const seen = new Set<string>();
  let bytesShown = 0;
  let budgetUsed = 2;
  const add = (line: EvidenceLine) => {
    if (seen.has(line.text) || !line.text.trim()) return;
    const bytes = Buffer.byteLength(JSON.stringify(line)) + 1;
    if (budgetUsed + bytes > maxBytes) return;
    selected.set(line.line, line);
    seen.add(line.text);
    budgetUsed += bytes;
    bytesShown += Buffer.byteLength(line.text);
  };
  for (const line of candidates) add(line);
  for (const line of candidates) {
    for (let i = Math.max(0, line.line - 1 - context); i < Math.min(lines.length, line.line + context); i++) {
      const neighbor = lines[i];
      if (neighbor) add(neighbor);
    }
  }
  return {
    evidence: [...selected.values()].sort((a, b) => a.line - b.line),
    truncated: { bytesTotal, bytesShown },
  };
}

export const CI_EVIDENCE_DEFAULTS = { maxBytes: 6144, maxOutputBytes: 16384, context: 2 } as const;

export interface BoundedCiEvidence {
  outputTruncated?: { bytesTotal: number; maxBytes: number; evidenceLines: number; annotations: number; jobs: number; failures: number; runs: number; unavailable: number };
  runs: unknown[];
  failures: Array<{
    annotations: unknown[];
    evidence: EvidenceLine[];
    truncated: Truncation;
    annotationsTruncated?: Truncation;
    jobs?: unknown[];
  }>;
  unavailable: unknown[];
}

function binarySearchTrim(maxCount: number, apply: (count: number) => void, fits: () => boolean): boolean {
  if (maxCount <= 0) return false;
  apply(maxCount);
  if (!fits()) return false;
  let lo = 1;
  let hi = maxCount;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    apply(mid);
    if (fits()) hi = mid;
    else lo = mid + 1;
  }
  apply(hi);
  return true;
}

function suffixByteSums(sizes: number[]): number[] {
  const sums = new Array<number>(sizes.length + 1).fill(0);
  let total = 0;
  for (let i = 0; i < sizes.length; i++) {
    total += sizes[sizes.length - 1 - i] ?? 0;
    sums[i + 1] = total;
  }
  return sums;
}

/** Bounds serialized CI evidence JSON to `maxBytes` using the same priority order as `ggh ci why --agent`. */
export function capCiEvidenceOutput<T extends BoundedCiEvidence>(result: T, maxBytes: number, serialize: (value: T) => string = JSON.stringify, limitName = "maxOutputBytes"): void {
  const bytes = () => Buffer.byteLength(serialize(result));
  const fits = () => bytes() <= maxBytes;
  const initialBytes = bytes();
  if (initialBytes <= maxBytes && !result.outputTruncated) return;
  const prior = result.outputTruncated;
  const omitted = prior
    ? { ...prior, bytesTotal: initialBytes + prior.bytesTotal, maxBytes }
    : { bytesTotal: initialBytes, maxBytes, evidenceLines: 0, annotations: 0, jobs: 0, failures: 0, runs: 0, unavailable: 0 };
  result.outputTruncated = omitted;
  if (fits()) return;

  // Phase 1: remove extra evidence lines beyond the first, from last failure to first.
  const phase1 = [...result.failures].reverse().filter((failure) => failure.evidence.length > 1).map((failure) => {
    const orig = failure.evidence;
    const removable = orig.length - 1;
    const tailSizes = orig.slice(1).map((line) => Buffer.byteLength(line.text));
    return { failure, orig, removable, origBytesShown: failure.truncated.bytesShown, suffixBytes: suffixByteSums(tailSizes) };
  });
  const totalExtraLines = phase1.reduce((sum, item) => sum + item.removable, 0);
  const baseEvidenceLines = omitted.evidenceLines;
  if (binarySearchTrim(totalExtraLines, (count) => {
    let remaining = count;
    for (const item of phase1) {
      const drop = Math.min(remaining, item.removable);
      remaining -= drop;
      item.failure.evidence = drop === 0 ? item.orig : item.orig.slice(0, item.orig.length - drop);
      item.failure.truncated.bytesShown = item.origBytesShown - (item.suffixBytes[drop] ?? 0);
    }
    omitted.evidenceLines = baseEvidenceLines + count;
  }, fits)) return;

  // Phase 2: remove annotations, from last failure to first.
  const phase2 = [...result.failures].reverse().filter((failure) => failure.annotations.length > 0).map((failure) => {
    const orig = failure.annotations;
    const origTruncated = failure.annotationsTruncated ? { ...failure.annotationsTruncated } : undefined;
    const sizes = orig.map((annotation) => Buffer.byteLength(JSON.stringify(annotation)));
    const suffixBytes = suffixByteSums(sizes);
    return { failure, orig, origTruncated, totalBytes: suffixBytes[orig.length] ?? 0, suffixBytes };
  });
  const totalAnnotations = phase2.reduce((sum, item) => sum + item.orig.length, 0);
  const baseAnnotations = omitted.annotations;
  if (binarySearchTrim(totalAnnotations, (count) => {
    let remaining = count;
    for (const item of phase2) {
      const drop = Math.min(remaining, item.orig.length);
      remaining -= drop;
      item.failure.annotations = drop === 0 ? item.orig : item.orig.slice(0, item.orig.length - drop);
      if (drop === 0) {
        if (item.origTruncated) item.failure.annotationsTruncated = { ...item.origTruncated };
        else delete item.failure.annotationsTruncated;
      } else {
        const base = item.origTruncated ?? { bytesTotal: item.totalBytes, bytesShown: item.totalBytes };
        item.failure.annotationsTruncated = {
          bytesTotal: base.bytesTotal,
          bytesShown: base.bytesShown - (item.suffixBytes[drop] ?? 0),
        };
      }
    }
    omitted.annotations = baseAnnotations + count;
  }, fits)) return;

  // Phase 3: remove extra grouped jobs beyond the first, from last failure to first.
  const phase3 = [...result.failures].reverse().filter((failure) => failure.jobs && failure.jobs.length > 1).map((failure) => {
    const orig = failure.jobs ?? [];
    return { failure, orig, removable: orig.length - 1 };
  });
  const totalExtraJobs = phase3.reduce((sum, item) => sum + item.removable, 0);
  const baseJobsPhase3 = omitted.jobs;
  if (binarySearchTrim(totalExtraJobs, (count) => {
    let remaining = count;
    for (const item of phase3) {
      const drop = Math.min(remaining, item.removable);
      remaining -= drop;
      item.failure.jobs = drop === 0 ? item.orig : item.orig.slice(0, item.orig.length - drop);
    }
    omitted.jobs = baseJobsPhase3 + count;
  }, fits)) return;

  // Phase 4: remove extra failures beyond the first.
  if (result.failures.length > 1) {
    const origFailures = result.failures;
    const removableFailures = origFailures.length - 1;
    const tailFailures = origFailures.slice(1);
    const suffixJobs = suffixByteSums(tailFailures.map((failure) => failure.jobs?.length ?? 1));
    const suffixLines = suffixByteSums(tailFailures.map((failure) => failure.evidence.length));
    const baseFailures = omitted.failures;
    const baseJobsPhase4 = omitted.jobs;
    const baseLinesPhase4 = omitted.evidenceLines;
    if (binarySearchTrim(removableFailures, (count) => {
      result.failures = origFailures.slice(0, origFailures.length - count);
      omitted.failures = baseFailures + count;
      omitted.jobs = baseJobsPhase4 + (suffixJobs[count] ?? 0);
      omitted.evidenceLines = baseLinesPhase4 + (suffixLines[count] ?? 0);
    }, fits)) return;
  }

  // Phase 5: remove the final remaining evidence line on the last failure.
  const lastFailure = result.failures[0];
  if (lastFailure && lastFailure.evidence.length > 0) {
    const line = lastFailure.evidence.pop();
    if (line) {
      lastFailure.truncated.bytesShown -= Buffer.byteLength(line.text);
      omitted.evidenceLines++;
    }
    if (fits()) return;
  }

  // Phase 6: remove the final remaining failure.
  if (result.failures.length > 0) {
    const failure = result.failures.pop();
    omitted.failures++;
    omitted.jobs += failure?.jobs?.length ?? 1;
    if (fits()) return;
  }

  // Phase 7: remove runs from the end.
  if (result.runs.length > 0) {
    const origRuns = result.runs;
    const baseRuns = omitted.runs;
    if (binarySearchTrim(origRuns.length, (count) => {
      result.runs = origRuns.slice(0, origRuns.length - count);
      omitted.runs = baseRuns + count;
    }, fits)) return;
  }

  // Phase 8: remove unavailable entries from the end.
  if (result.unavailable.length > 0) {
    const origUnavailable = result.unavailable;
    const baseUnavailable = omitted.unavailable;
    if (binarySearchTrim(origUnavailable.length, (count) => {
      result.unavailable = origUnavailable.slice(0, origUnavailable.length - count);
      omitted.unavailable = baseUnavailable + count;
    }, fits)) return;
  }

  throw new Error(`Target identity exceeds ${limitName}. Increase the total output budget.`);
}
