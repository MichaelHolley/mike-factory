import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStorage, type Harness } from "@earendil-works/pi-durable";
import { afterEach, beforeEach } from "vitest";
import { openAgentHarness } from "../../src/agent/harness.ts";
import { STATUS_MARKER } from "../../src/agent/tasks/status.ts";
import { ctx, REPO, type World } from "./support.ts";

/** The current test's temp directory, set by `useTempDir`. */
export let dir: string;

let open: Harness[] = [];

/** Gives each test of the calling file a fresh temp directory, and closes the harnesses it opened afterwards. */
export function useTempDir() {
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "agent-test-"));
    open = [];
  });

  afterEach(async () => {
    for (const harness of open) await harness.close(ctx);
    await rm(dir, { recursive: true, force: true });
  });
}

/** Closes `harness` after the test. */
export const track = (harness: Harness) => open.push(harness);

export async function launch(world: World, issueNumbers: number[] = [1]) {
  for (const number of issueNumbers) {
    world.github.addIssue(REPO, { number, title: "Add hello", body: "Please add hello.txt." });
  }

  const { harness, service } = await openAgentHarness(
    { storage: new MemoryStorage(), models: world.models, deps: world.deps },
    ctx,
  );

  track(harness);
  return { harness, service };
}

export const status = (world: World, issue = 1) =>
  world.github.commentsOn(REPO, issue).find((comment) => comment.body.startsWith(`<!-- ${STATUS_MARKER} -->`))?.body;

export async function waitFor(predicate: () => boolean, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;

  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
