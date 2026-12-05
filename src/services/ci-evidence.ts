import { stripVTControlCharacters } from "node:util";

export interface EvidenceLine { line: number; text: string }
export interface Truncation { bytesTotal: number; bytesShown: number }

const errorPattern = /\b(?:error|fail(?:ed|ure)?|assert(?:ion)?|exception|fatal|panic)\b|\w*Error\b|\bTS\d{4,}\b|\bat\s+.+:\d+|\.[a-z]+:\d+(?::\d+)?/i;
const summaryPattern = /see\b.+\bstep\b|\bstep\b.+\b(?:details|logs?)\b|process completed with exit code|error command failed|ELIFECYCLE|\b(?:tests?|fixtures?|checks?) (?:have )?failed|\d+ failed|failed to render|^[\w &-]+: (?:failure|failed)\b|['"]failure['"] !=/i;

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
  const errors = lines.filter(line => errorPattern.test(line) && !/^(?:##\[group\]Run |echo |if |['"](?:success|failure))/.test(line.trimStart()));
  return lines.join("\n").trim().length < 120 || errors.length === 0 ||
    errors.every(line => summaryPattern.test(line)) ||
    lines.some(line => /see\b.+\bstep\b|refer to\b.+\bstep\b/i.test(line));
}

/** Ignore source positions and repeated prefixes when comparing failures across jobs. */
export function evidenceSignature(log: string): string {
  const errors = [...new Set(logLines(log).filter(line => errorPattern.test(line.text)).map(line => line.text.trim()))].sort();
  return errors.length ? JSON.stringify(errors) : "";
}

/** Match first, add context second, then spend the byte budget on matches before context. */
export function extractEvidence(log: string, maxBytes: number, context: number): { evidence: EvidenceLine[]; truncated: Truncation } {
  const lines = logLines(log);
  const matches = lines.filter(line => errorPattern.test(line.text));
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
    truncated: { bytesTotal: Buffer.byteLength(log), bytesShown },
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

/** Bounds serialized CI evidence JSON to `maxBytes` using the same priority order as `ggh ci why --agent`. */
export function capCiEvidenceOutput<T extends BoundedCiEvidence>(result: T, maxBytes: number, serialize: (value: T) => string = JSON.stringify, limitName = "maxOutputBytes"): void {
  const bytes = () => Buffer.byteLength(serialize(result));
  const bytesTotal = bytes();
  if (bytesTotal <= maxBytes) return;
  const omitted = { bytesTotal, maxBytes, evidenceLines: 0, annotations: 0, jobs: 0, failures: 0, runs: 0, unavailable: 0 };
  result.outputTruncated = omitted;
  while (bytes() > maxBytes) {
    const withExtraLines = result.failures.findLast((failure) => failure.evidence.length > 1);
    const withAnnotations = result.failures.findLast((failure) => failure.annotations.length > 0);
    const withEvidence = result.failures.findLast((failure) => failure.evidence.length > 0);
    const withJobs = result.failures.findLast((failure) => failure.jobs && failure.jobs.length > 1);
    if (withExtraLines) {
      const line = withExtraLines.evidence.pop();
      if (line) { withExtraLines.truncated.bytesShown -= Buffer.byteLength(line.text); omitted.evidenceLines++; }
    } else if (withAnnotations) {
      const annotation = withAnnotations.annotations.pop();
      if (annotation) {
        const size = Buffer.byteLength(JSON.stringify(annotation));
        const shown = withAnnotations.annotations.reduce<number>((total, item) => total + Buffer.byteLength(JSON.stringify(item)), 0);
        withAnnotations.annotationsTruncated ??= { bytesTotal: shown + size, bytesShown: shown + size };
        withAnnotations.annotationsTruncated.bytesShown -= size;
        omitted.annotations++;
      }
    } else if (withJobs) {
      withJobs.jobs?.pop();
      omitted.jobs++;
    } else if (result.failures.length > 1) {
      const failure = result.failures.pop();
      omitted.failures++;
      omitted.jobs += failure?.jobs?.length ?? 1;
      omitted.evidenceLines += failure?.evidence.length ?? 0;
    } else if (withEvidence) {
      const line = withEvidence.evidence.pop();
      if (line) { withEvidence.truncated.bytesShown -= Buffer.byteLength(line.text); omitted.evidenceLines++; }
    } else if (result.failures.length) {
      result.failures.pop();
      omitted.failures++;
      omitted.jobs++;
    } else if (result.runs.length) {
      result.runs.pop();
      omitted.runs++;
    } else if (result.unavailable.length) {
      result.unavailable.pop();
      omitted.unavailable++;
    } else {
      throw new Error(`Target identity exceeds ${limitName}. Increase the total output budget.`);
    }
  }
}
