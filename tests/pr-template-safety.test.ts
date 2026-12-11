import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findPrTemplate, findPrTemplateByName, listPrTemplates } from "../src/services/git.ts";

const roots: string[] = [];

function createTempRepo(): { parent: string; repo: string } {
  const parent = mkdtempSync(join(tmpdir(), "ggh-pr-template-"));
  roots.push(parent);
  const repo = join(parent, "repo");
  mkdirSync(repo, { recursive: true });
  const init = Bun.spawnSync(["git", "init", "-b", "main"], { cwd: repo, stdout: "pipe", stderr: "pipe" });
  if (init.exitCode !== 0) throw new Error(init.stderr.toString());
  return { parent, repo };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("PR template symlink boundaries", () => {
  test("rejects symlinked template files pointing inside or outside the repository", async () => {
    const { parent, repo } = createTempRepo();
    const localPlaceholder = join(repo, "local-config.txt");
    const outsidePlaceholder = join(parent, "outside-config.txt");
    writeFileSync(localPlaceholder, "LOCAL_PLACEHOLDER=1\n");
    writeFileSync(outsidePlaceholder, "OUTSIDE_PLACEHOLDER=1\n");

    const githubDir = join(repo, ".github");
    mkdirSync(githubDir, { recursive: true });
    symlinkSync("../local-config.txt", join(githubDir, "pull_request_template.md"));

    expect(await findPrTemplate(repo)).toBeNull();
    expect(await listPrTemplates(repo)).toEqual([]);

    rmSync(join(githubDir, "pull_request_template.md"));
    symlinkSync(outsidePlaceholder, join(githubDir, "pull_request_template.md"));
    expect(await findPrTemplate(repo)).toBeNull();
    expect(await listPrTemplates(repo)).toEqual([]);
  });

  test("rejects symlinked ancestor directories and symlinked named templates", async () => {
    const { parent, repo } = createTempRepo();
    const externalDir = join(parent, "external-templates");
    mkdirSync(externalDir, { recursive: true });
    writeFileSync(join(externalDir, "pull_request_template.md"), "EXTERNAL_TEMPLATE\n");

    symlinkSync(externalDir, join(repo, ".github"));
    expect(await findPrTemplate(repo)).toBeNull();
    expect(await listPrTemplates(repo)).toEqual([]);

    rmSync(join(repo, ".github"));
    const multiDir = join(repo, ".github", "PULL_REQUEST_TEMPLATE");
    mkdirSync(multiDir, { recursive: true });
    const targetFile = join(repo, "local-notes.txt");
    writeFileSync(targetFile, "LOCAL_NOTES_PLACEHOLDER\n");
    symlinkSync("../../local-notes.txt", join(multiDir, "linked.md"));
    writeFileSync(join(multiDir, "feature.md"), "## Feature Template\n");

    const templates = await listPrTemplates(repo);
    expect(templates.map((item) => item.name)).toEqual(["feature"]);
    expect(await findPrTemplateByName("linked", repo)).toBeNull();
    expect(await findPrTemplateByName("feature", repo)).toBe("## Feature Template\n");
  });

  test("loads regular PR template files inside the repository", async () => {
    const { repo } = createTempRepo();
    const githubDir = join(repo, ".github");
    mkdirSync(githubDir, { recursive: true });
    writeFileSync(join(githubDir, "pull_request_template.md"), "## Summary\n");

    expect(await findPrTemplate(repo)).toBe("## Summary\n");
    const listed = await listPrTemplates(repo);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.content).toBe("## Summary\n");
  });
});
