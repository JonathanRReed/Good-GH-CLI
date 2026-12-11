import type { Command } from "commander";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { closeSync, constants, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import skill from "../../skills/ggh/SKILL.md" with { type: "text" };
import packedReference from "../generated/skill-reference.ts";
import { gunzipSync } from "node:zlib";
import { dryRun } from "../utils/flags.ts";
import { recordCompletedEffect } from "../services/runtime.ts";
import { confirmOrAbort, data, fail, jsonOut } from "../utils/ui.ts";

const providerGuidance = "T3 Code uses the selected provider's skills directory. Use --install claude or --install codex, or --install /absolute/path/to/skills/ggh for another provider.";

function stat(path: string) {
  try { return lstatSync(path); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

function isDarwinRootAlias(path: string): boolean {
  return process.platform === "darwin" && (path === "/tmp" || path === "/var" || path === "/etc");
}

function isWithinDirectory(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

function validateSkillDestination(target: string, rawInstall: string, trustedBase?: string): void {
  const absTarget = resolve(target);
  const absCwd = resolve(process.cwd());
  let realCwd = absCwd;
  try { realCwd = realpathSync.native(absCwd); } catch { /* keep unresolved cwd */ }

  if (rawInstall !== "claude" && rawInstall !== "codex" && rawInstall !== "~" && !rawInstall.startsWith("~/") && !isAbsolute(rawInstall)) {
    let cursor = realCwd;
    for (const segment of rawInstall.split(/[\\/]+/).filter(Boolean)) {
      if (segment === ".") continue;
      if (segment === "..") { cursor = dirname(cursor); continue; }
      cursor = join(cursor, segment);
      const entry = stat(cursor);
      if (!entry) break;
      if (entry.isSymbolicLink()) throw new Error(`Skill destination cannot traverse a symlinked directory: ${cursor}`);
      if (!entry.isDirectory()) throw new Error(`Skill destination ancestor is not a directory: ${cursor}`);
    }
  }

  const startBase = trustedBase && isWithinDirectory(resolve(trustedBase), absTarget) ? resolve(trustedBase)
    : isWithinDirectory(absCwd, absTarget) ? absCwd
      : isWithinDirectory(realCwd, absTarget) ? realCwd
        : parse(absTarget).root;
  let current = startBase;
  for (const segment of relative(startBase, absTarget).split(/[\\/]+/).filter(Boolean)) {
    current = join(current, segment);
    if (isDarwinRootAlias(current)) continue;
    const entry = stat(current);
    if (!entry) break;
    if (entry.isSymbolicLink()) throw new Error(`Skill destination cannot traverse a symlinked directory: ${current}`);
    if (!entry.isDirectory()) throw new Error(`Skill destination must be a directory, not a file or symlink: ${current}`);
  }
}

function writeSkillFileNoFollow(filePath: string, text: string, force: boolean): void {
  const flags = constants.O_WRONLY | constants.O_CREAT | (force ? constants.O_TRUNC : constants.O_EXCL) | (constants.O_NOFOLLOW || 0);
  const fd = openSync(filePath, flags, 0o666);
  try {
    writeFileSync(fd, text, "utf8");
  } finally {
    closeSync(fd);
  }
}

export function registerAgentSkillCommand(agent: Command): void {
  agent.command("skill")
    .description("Print the ggh skill or install it for an agent host")
    .option("--install <host-or-path>", "Install for claude, codex, or an explicit skill directory; t3 explains provider paths")
    .option("--force", "Allow replacing differing skill files")
    .option("-y, --yes", "Approve installation without prompting")
    .option("--dry-run", "Show installation paths without writing files")
    .action(async (options: { install?: string; force?: boolean; yes?: boolean }) => {
      if (!options.install) {
        if (!jsonOut({ schemaVersion: 1, skill })) data(skill);
        return;
      }
      if (options.install === "t3") {
        if (!jsonOut({ schemaVersion: 1, guidance: providerGuidance })) data(providerGuidance);
        return;
      }
      // Personal skill conventions, verified 2026-10-22:
      // https://code.claude.com/docs/en/skills#choose-where-skills-load
      // https://developers.openai.com/codex/skills/ (redirects to https://learn.chatgpt.com/docs/build-skills)
      // Claude: ~/.claude/skills; Codex: ~/.agents/skills. Explicit paths support legacy ~/.codex/skills.
      const home = homedir();
      const usesHomeBase = options.install === "claude" || options.install === "codex" || options.install === "~" || options.install.startsWith("~/");
      const target = options.install === "claude" ? join(home, ".claude", "skills", "ggh")
        : options.install === "codex" ? join(home, ".agents", "skills", "ggh")
          : resolve(options.install === "~" ? home : options.install.startsWith("~/") ? join(home, options.install.slice(2)) : options.install);
      const trustedBase = usesHomeBase ? home : isWithinDirectory(resolve(home), target) && !isWithinDirectory(resolve(process.cwd()), target) ? home : undefined;
      const files = { "SKILL.md": skill, "reference.md": gunzipSync(Buffer.from(packedReference, "base64")).toString("utf8") };
      const paths = Object.keys(files).map(name => join(target, name));
      const payload = { schemaVersion: 1, target, files: paths };
      try {
        validateSkillDestination(target, options.install, trustedBase);
        const directory = stat(target);
        if (directory && (!directory.isDirectory() || directory.isSymbolicLink())) throw new Error(`Skill destination must be a directory, not a file or symlink: ${target}`);
        const writes: Array<{ path: string; text: string }> = [];
        for (const [name, text] of Object.entries(files)) {
          const path = join(target, name);
          const existing = stat(path);
          if (existing && (!existing.isFile() || existing.isSymbolicLink())) throw new Error(`Refusing to replace a non-regular skill file: ${path}`);
          if (existing && readFileSync(path, "utf8") === text) continue;
          if (existing && !options.force) {
            fail(`Skill file differs: ${path}. Inspect it and pass --force to replace it.`, { code: "confirmation_required", requiredInputs: [{ name: "--force", description: "Allow replacing the differing skill files after inspection" }] });
            jsonOut(payload);
            return;
          }
          writes.push({ path, text });
        }
        if (dryRun(`install ggh skill in ${target}: ${writes.map(file => file.path).join(", ") || "already current"}`)) {
          jsonOut({ ...payload, writes: writes.map(file => file.path) });
          return;
        }
        if (!writes.length) {
          if (!jsonOut({ ...payload, unchanged: true })) data(`Skill already current: ${target}`);
          return;
        }
        if (!(await confirmOrAbort(`Install ggh skill in ${target}${options.force ? " and replace differing files" : ""}?`, { assumeYes: options.yes }))) {
          jsonOut(payload);
          return;
        }
        validateSkillDestination(target, options.install, trustedBase);
        mkdirSync(target, { recursive: true });
        if (!directory) recordCompletedEffect(`skill_directory_created:${target}`);
        for (const file of writes) {
          writeSkillFileNoFollow(file.path, file.text, Boolean(options.force));
          recordCompletedEffect(`skill_file_written:${file.path}`);
        }
        if (!jsonOut(payload)) data(`Installed ggh skill: ${target}`);
      } catch (error) {
        fail(error instanceof Error ? error.message : "Skill installation failed.");
        jsonOut(payload);
      }
    });
}
