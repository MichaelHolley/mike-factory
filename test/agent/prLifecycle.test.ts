import { existsSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { IssueState } from "../../src/agent/docs.ts";
import type { IssueService } from "../../src/contracts.ts";
import type { PrState } from "../../src/runStatus.ts";
import {
  autopilot,
  commitFile,
  conversationIdOf,
  createWorld,
  ctx,
  git,
  issueStateOf,
  pipelineResult,
  REPO,
  startAction,
  textOf,
  type World,
} from "./support.ts";
import { dir, launch, useTempDir } from "./setup.ts";

useTempDir();

describe("pull request lifecycle", () => {
  it("follows the PR from review to merged, closed and reopened", async () => {
    const world = createWorld({ dir });
    autopilot(world.faux);
    const { harness, service } = await launch(world);
    await service.start(startAction(1, "comment-1"));
    await pipelineResult(harness, 1);
    const prState = (state: PrState, branch = "mike/1-add-hello") =>
      service.prState({ kind: "pr-state", repo: REPO, issue: 1, branch, state });
    const phase = async () => (await service.status())[0]?.phase;
    expect(await phase()).toBe("review");

    await prState("merged", "mike/1-other-work");
    expect(await phase()).toBe("review");
    expect(existsSync(world.deps.worktrees.worktreePath(REPO, 1))).toBe(true);

    await prState("closed");
    expect(await phase()).toBe("closed");
    expect(existsSync(world.deps.worktrees.worktreePath(REPO, 1))).toBe(false);
    expect(await world.deps.worktrees.issues(REPO)).toEqual([]);

    await prState("open");
    expect(await phase()).toBe("review");

    await prState("merged");
    await prState("merged");
    expect((await service.status())[0]).toMatchObject({ phase: "merged", prState: "merged" });
  });

  it("puts a follow-up PR after a merge back in review", async () => {
    const world = createWorld({ dir });
    autopilot(world.faux, (messages) =>
      textOf(messages.at(-1)).includes("also add more") ? commitFile("more.txt", "more") : undefined,
    );
    const { harness, service } = await launch(world);
    await service.start(startAction(1, "comment-1"));
    await pipelineResult(harness, 1);
    world.github.prs[0]!.state = "closed";
    git(world.remote, "branch", "-D", "mike/1-add-hello");
    await service.prState({ kind: "pr-state", repo: REPO, issue: 1, branch: "mike/1-add-hello", state: "merged" });

    await service.start(startAction(1, "comment-2", "also add more"));
    expect((await pipelineResult(harness, 1)).status).toBe("completed");

    expect(world.github.prs).toHaveLength(2);
    expect((await service.status())[0]).toMatchObject({ prUrl: world.github.prs[1]!.url, phase: "review" });
  });

  it("opens a second PR on a new branch after the first closed and left its remote branch", async () => {
    const world = createWorld({ dir });
    autopilot(world.faux, (messages) =>
      textOf(messages.at(-1)).includes("start over") ? commitFile("second.txt", "second") : undefined,
    );
    const { harness, service } = await launch(world);
    await service.start(startAction(1, "comment-1"));
    await pipelineResult(harness, 1);
    const oldHead = git(world.remote, "rev-parse", "mike/1-add-hello");

    world.github.prs[0]!.state = "closed";
    await service.prState({ kind: "pr-state", repo: REPO, issue: 1, branch: "mike/1-add-hello", state: "closed" });

    const { prepare } = world.deps.worktrees;
    const storedBranches: (string | undefined)[] = [];
    vi.spyOn(world.deps.worktrees, "prepare").mockImplementation(async (...args) => {
      storedBranches.push((await issueStateOf(harness, 1))?.branch);
      return prepare(...args);
    });

    await service.start(startAction(1, "comment-2", "start over"));
    expect((await pipelineResult(harness, 1)).status).toBe("completed");

    expect(storedBranches).toEqual(["mike/1-add-hello-2"]);
    expect(world.github.prs.map(({ head, state }) => `${head}:${state}`)).toEqual([
      "mike/1-add-hello:closed",
      "mike/1-add-hello-2:open",
    ]);
    expect(git(world.remote, "rev-parse", "mike/1-add-hello")).toBe(oldHead);
    expect((await service.status())[0]).toMatchObject({ prUrl: world.github.prs[1]!.url, phase: "review" });
  });

  it("keeps a merge recorded while publish still saw the PR open", async () => {
    const world = createWorld({ dir });
    autopilot(world.faux, (messages) =>
      textOf(messages.at(-1)).includes("also add more") ? commitFile("more.txt", "more") : undefined,
    );
    const { harness, service } = await launch(world);
    await service.start(startAction(1, "comment-1"));
    await pipelineResult(harness, 1);
    await service.prState({ kind: "pr-state", repo: REPO, issue: 1, branch: "mike/1-add-hello", state: "merged" });

    await service.start(startAction(1, "comment-2", "also add more"));
    expect((await pipelineResult(harness, 1)).status).toBe("completed");

    expect(world.github.prs).toHaveLength(1);
    expect((await service.status())[0]).toMatchObject({ phase: "merged", prState: "merged" });
  });

  it("sweeps only the worktrees of closed issues and records PRs merged without a webhook", async () => {
    const world = createWorld({ dir });
    autopilot(world.faux);
    const { harness, service } = await launch(world, [1, 2]);
    await Promise.all([service.start(startAction(1, "comment-1")), service.start(startAction(2, "comment-2"))]);
    await pipelineResult(harness, 1);
    await pipelineResult(harness, 2);

    world.github.closeIssue(REPO, 1);
    await service.sweep();

    expect(await world.deps.worktrees.issues(REPO)).toEqual([2]);
    const phases = (await service.status()).map(({ issue, phase }) => `${issue}:${phase}`).sort();
    expect(phases).toEqual(["1:merged", "2:review"]);
  });

  describe("sweep", () => {
    const finishedRuns = async (world: World, issues: number[]) => {
      autopilot(world.faux);
      const run = await launch(world, issues);
      for (const issue of issues) {
        await run.service.start(startAction(issue, `comment-${issue}`));
        await pipelineResult(run.harness, issue);
      }
      const prOf = (issue: number) => world.github.prs.find((pr) => pr.head.startsWith(`mike/${issue}-`))!;
      return { ...run, prOf };
    };
    const phases = async (service: IssueService) =>
      (await service.status()).map(({ issue, phase }) => `${issue}:${phase}`).sort();

    it("settles a run whose PR merged without a webhook, even without a worktree", async () => {
      const world = createWorld({ dir });
      const { service, prOf } = await finishedRuns(world, [1, 2]);
      prOf(1).state = "merged";
      await world.deps.worktrees.remove(REPO, 1);

      await service.sweep();
      await service.sweep();

      expect(await phases(service)).toEqual(["1:merged", "2:review"]);
      expect(await world.deps.worktrees.issues(REPO)).toEqual([2]);
    });

    it("settles a run published before PR numbers were stored, using its PR URL", async () => {
      const world = createWorld({ dir });
      const { harness, service, prOf } = await finishedRuns(world, [1]);
      const conversation = (await harness.conversation((await conversationIdOf(harness, 1))!, ctx))!;
      await conversation.commit(async (tx) => {
        const state = await tx.doc(IssueState, conversation.id);
        state.prNumber = null;
        state.prState = null;
      }, ctx);
      prOf(1).state = "merged";

      await service.sweep();

      expect(await phases(service)).toEqual(["1:merged"]);
    });

    it("settles a run whose PR closed without a webhook and removes its worktree", async () => {
      const world = createWorld({ dir });
      const { service, prOf } = await finishedRuns(world, [1]);
      prOf(1).state = "closed";

      await service.sweep();

      expect(await phases(service)).toEqual(["1:closed"]);
      expect(await world.deps.worktrees.issues(REPO)).toEqual([]);
    });

    it("logs a GitHub failure for one run and still settles the next", async () => {
      const world = createWorld({ dir });
      const { service, prOf } = await finishedRuns(world, [1, 2]);
      prOf(1).state = "merged";
      prOf(2).state = "merged";
      const getPr = world.github.getPr.bind(world.github);
      vi.spyOn(world.github, "getPr").mockImplementation(async (repo, number) => {
        if (number === prOf(1).number) throw new Error("502 Bad Gateway");
        return getPr(repo, number);
      });

      await service.sweep();

      expect(await phases(service)).toEqual(["1:review", "2:merged"]);
      expect(world.logs.filter(({ msg }) => msg === "sweep failed for pull request")).toHaveLength(1);
    });
  });
});
