import { afterEach, describe, expect, it } from "bun:test";
import { DRY_RUN_CAPABLE, JSON_CAPABLE, REPO_SCOPED } from "../src/utils/flags.ts";
import { createProgram } from "../src/index.ts";
import { resetFlags } from "../src/services/runtime.ts";

const program = await createProgram();
const registered = new Set(program.commands.map((c) => c.name()));

describe("global flag contract", () => {
  // Parsing a command runs the preAction hook, which writes the process-wide
  // runtime flags (AI is off by default). Put them back for the next file.
  afterEach(() => resetFlags());

  it("every advertised domain is a registered command", () => {
    for (const domain of [...JSON_CAPABLE, ...DRY_RUN_CAPABLE, ...REPO_SCOPED]) {
      expect(registered.has(domain), `${domain} is in a capability set but not registered`).toBe(true);
    }
  });
});
