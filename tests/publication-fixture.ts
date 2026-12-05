import type { runFixture } from "./cli-fixture.ts";

export async function approvedPublicationArgs(
  args: string[],
  invoke: (args: string[]) => ReturnType<typeof runFixture>,
): Promise<string[]> {
  const preview = await invoke([...args, "--dry-run", "--json"]);
  if (preview.exitCode !== 0) throw new Error(preview.stderr);
  const value = JSON.parse(preview.stdout);
  const snapshotId = value.result?.snapshotId ?? value.snapshotId;
  if (typeof snapshotId !== "string" || !/^[a-f0-9]{64}$/.test(snapshotId)) throw new Error("Publication preview did not return a snapshot ID.");
  return [...args, "--approve-plan", snapshotId];
}
