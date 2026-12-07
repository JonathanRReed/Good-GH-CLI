import { describe, expect, it } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { version } from "../package.json";

describe.skipIf(process.platform === "win32" || !Bun.which("make"))("Makefile packaging", () => {
  it("installs, runs, and uninstalls the lean CLI under a prefix containing spaces", () => {
    const root = mkdtempSync(join(tmpdir(), "ggh-make-install-"));
    const repo = join(import.meta.dir, "..");
    const prefix = join(root, "install space");
    try {
      for (const dir of ["src", "bin", "dist", "man"]) mkdirSync(join(root, dir));
      for (const file of ["Makefile", "LICENSE", "man/ggh.1", "bin/bunfig.toml"]) copyFileSync(join(repo, file), join(root, file));
      const build = Bun.spawnSync([process.execPath, "build", join(repo, "bin/ggh.ts"), "--target=bun", `--outfile=${join(root, "dist/ggh.js")}`], {
        cwd: repo, stdout: "pipe", stderr: "pipe",
      });
      expect(build.exitCode).toBe(0);
      for (const target of ["install-lean", "uninstall"]) {
        const result = Bun.spawnSync(["make", "-o", "build-lean", "-o", "man", target, `PREFIX=${prefix}`], {
          cwd: root, stdout: "pipe", stderr: "pipe",
          env: { ...process.env, GGH_NO_PLUGINS: "1" },
        });
        expect(result.exitCode).toBe(0);
        const executable = join(prefix, "bin/ggh");
        if (target === "install-lean") {
          const launch = Bun.spawnSync([executable, "--version"], { stdout: "pipe", stderr: "pipe" });
          expect(launch.exitCode).toBe(0);
          expect(launch.stdout.toString().trim()).toBe(version);
        } else {
          expect(existsSync(executable)).toBe(false);
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
