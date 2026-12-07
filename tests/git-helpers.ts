/**
 * Helpers used only by tests. Moved out of src/services/git.ts
 * so production code does not ship test-only surface.
 */

import { getRemotes } from "../src/services/git.ts";

export async function hasRemote(name = "origin", cwd = process.cwd()): Promise<boolean> {
  const remotes = await getRemotes(cwd);
  return remotes.includes(name);
}
