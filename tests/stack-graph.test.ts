import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { run } from "../src/utils/exec.ts";
import { fixtureRoot } from "./cli-fixture.ts";

const root = fixtureRoot("ggh-stack-graph-");
const repo = join(root, "repo");
const branchCount = 20;

beforeAll(() => {
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "base.txt"), "base\n");
  git("add", "base.txt");
  git("commit", "-q", "-m", "base");
  for (let i = 1; i <= branchCount; i++) {
    const name = `stack-${String(i).padStart(2, "0")}`;
    git("checkout", "-q", "-b", name, "main");
    writeFileSync(join(repo, `${name}.txt`), `${name}\n`);
    git("add", `${name}.txt`);
    git("commit", "-q", "-m", name);
    git("config", `branch.${name}.gh-merge-base`, "main");
  }
  git("checkout", "-q", "main");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("stack graph concurrency bound", () => {
  it("caps concurrent git rev-list calls in getStackGraph", async () => {
    const stackModule = new URL("../src/services/git/stack.ts", import.meta.url).href;
    const script = `
      const origSpawn = Bun.spawn.bind(Bun);
      let inFlight = 0;
      let maxInFlight = 0;
      let totalRevList = 0;
      Bun.spawn = (argv, options) => {
        const proc = origSpawn(argv, options);
        if (argv[0] === "git" && argv[1] === "rev-list") {
          totalRevList++;
          inFlight++;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          const delayed = proc.exited.then(async (code) => {
            await new Promise((r) => setTimeout(r, 15));
            inFlight--;
            return code;
          });
          return new Proxy(proc, {
            get(target, prop) {
              if (prop === "exited") return delayed;
              const value = Reflect.get(target, prop, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        }
        return proc;
      };
      const { getStackGraph } = await import(${JSON.stringify(stackModule)});
      const graph = await getStackGraph(${JSON.stringify(repo)});
      const summary = [...graph.values()]
        .filter((node) => node.parent === "main")
        .map((node) => ({ branch: node.branch, ahead: node.ahead, behind: node.behind }));
      console.log(JSON.stringify({ maxInFlight, totalRevList, count: summary.length, allOneAhead: summary.every((s) => s.ahead === 1 && s.behind === 0) }));
    `;
    const result = await run(process.execPath, ["-e", script]);
    const stats = JSON.parse(result.stdout) as { maxInFlight: number; totalRevList: number; count: number; allOneAhead: boolean };
    expect(stats.totalRevList).toBe(branchCount);
    expect(stats.count).toBe(branchCount);
    expect(stats.allOneAhead).toBe(true);
    expect(stats.maxInFlight).toBeLessThanOrEqual(8);
  });
});
