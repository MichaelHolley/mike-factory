import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Message } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { AgentReviews } from "../../src/agent/docs.ts";
import { openAgentHarness } from "../../src/agent/harness.ts";
import type { IssueService } from "../../src/contracts.ts";
import { NO_CHANGES_STATUS } from "../../src/agent/tasks/status.ts";
import {
  autopilot,
  commentFeedback,
  commitFile,
  conversationIdOf,
  draftPr,
  createWorld,
  ctx,
  git,
  issueStateOf,
  pipelineResult,
  REPO,
  startAction,
  stopAction,
  submitReview,
  textOf,
  type World,
} from "./support.ts";
import { dir, launch, status, track, useTempDir, waitFor } from "./setup.ts";

useTempDir();

describe("agent review", () => {
  const bash = (command: string) => fauxAssistantMessage(fauxToolCall("bash", { command }), { stopReason: "toolUse" });
  const answer = (id: string, outcome: "fixed" | "declined", note: string) =>
    fauxAssistantMessage(fauxToolCall("respond_to_finding", { id, outcome, note }), { stopReason: "toolUse" });
  const reviewsOf = async (service: IssueService) => {
    const watch = (await service.watchReviews(REPO, 1, () => {}))!;
    watch.stop();
    return watch.items();
  };
  const follow = (service: IssueService, text: string) =>
    service.message({ repo: REPO, issue: 1, id: randomUUID(), text });
  const usedTool = (messages: Message[], name: string) =>
    messages.some((message) => message.role === "toolResult" && message.toolName === name);

  it("sends the findings back to the implementing agent and opens the PR once they are handled", async () => {
    const world = createWorld({ dir });
    world.deps.publicUrl = "https://factory.example.com";
    const prsAtFindings: number[] = [];
    let reviewerContext = "";

    autopilot(
      world.faux,
      (messages) => {
        const last = messages.at(-1);
        if (textOf(last).includes("<agent-review>")) {
          prsAtFindings.push(world.github.prs.length);
          return commitFile("handled.txt", "ok");
        }
        if (!messages.some((m) => textOf(m).includes("<agent-review>")) || last?.role !== "toolResult")
          return undefined;
        if (last.toolName === "bash") return answer("1.1", "fixed", "Handled it.");
        return JSON.stringify(last).includes("Saved") && !JSON.stringify(messages).includes("On purpose.")
          ? answer("1.2", "declined", "On purpose.")
          : undefined;
      },
      (messages) => {
        reviewerContext = JSON.stringify(messages);
        return submitReview("Close, but not done.", [
          { severity: "major", title: "Empty input crashes", body: "It throws.", path: "hello.txt", line: 1 },
          { severity: "minor", title: "Odd name", body: "Rename it." },
        ]);
      },
    );
    const { harness, service } = await launch(world);

    await service.start(startAction(1, "comment-1"));
    expect((await pipelineResult(harness, 1)).status).toBe("completed");

    expect(prsAtFindings).toEqual([0]);
    expect(git(world.remote, "show", "mike/1-add-hello:handled.txt")).toBe("ok");
    expect(reviewerContext).toContain("Please add hello.txt.");
    expect(reviewerContext).not.toContain("Done: wrote hello.txt.");

    const reviews = await reviewsOf(service);
    expect(reviews).toMatchObject([
      {
        id: 1,
        status: "done",
        summary: "Close, but not done.",
        findings: [
          { id: "1.1", path: "hello.txt", line: 1, resolution: { outcome: "fixed", note: "Handled it." } },
          { id: "1.2", path: null, line: null, resolution: { outcome: "declined", note: "On purpose." } },
        ],
      },
    ]);
    expect(status(world)).toContain(
      `[Agent review](https://factory.example.com/runs/${REPO}/1/review): 2 findings, 1 fixed, 1 declined`,
    );

    const [run] = await service.status();
    expect(run!.agentReviews).toEqual({
      done: 1,
      costUsd: reviews[0]!.costUsd,
      findings: [
        { severity: "major", outcome: "fixed" },
        { severity: "minor", outcome: "declined" },
      ],
    });
  });

  it.each([
    {
      name: "ends without submitting",
      review: () => fauxAssistantMessage("Looks fine."),
      error: "without submitting",
    },
    { name: "runs out of budget", review: undefined, error: "cost budget exhausted" },
  ])("still opens the PR when the reviewer $name", async ({ review, error }) => {
    const world = createWorld({ dir, ...(!review && { config: { maxReviewCostUsd: 0 } }) });
    autopilot(world.faux, undefined, review);
    const { harness, service } = await launch(world);

    await service.start(startAction(1, "comment-1"));
    expect((await pipelineResult(harness, 1)).status).toBe("completed");

    expect(world.github.prs).toHaveLength(1);
    expect(await reviewsOf(service)).toMatchObject([
      { status: "failed", error: expect.stringContaining(error), findings: [] },
    ]);
    expect(status(world)).toContain("Agent review: failed");
    expect(JSON.stringify(await service.transcript(REPO, 1))).not.toContain("<agent-review>");
  });

  it("guards the reviewer's commands and drops everything it changes", async () => {
    const world = createWorld({ dir });
    let results = "";
    let tools: string[] = [];
    autopilot(world.faux, undefined, (messages) => {
      const system = messages.find((message) => message.role === "system");
      tools = (system?.toolsAdded ?? []).map(({ name }) => name);
      results = JSON.stringify(messages.filter((message) => message.role === "toolResult"));
      if (!usedTool(messages, "bash")) return bash("git push origin HEAD");
      if (!results.includes("committed"))
        return bash(
          "echo changed > hello.txt && echo x > scratch.txt && git add hello.txt && git -c user.name=r -c user.email=r@e.x commit -qm 'fix: sneak in' && echo committed",
        );
      return undefined;
    });
    const { harness, service } = await launch(world);

    await service.start(startAction(1, "comment-1"));
    expect((await pipelineResult(harness, 1)).status).toBe("completed");

    expect(results).toContain("Blocked: git push");
    expect(results).toContain("committed");
    expect(tools.toSorted()).toEqual([
      "bash",
      "get_issue",
      "list_issue_comments",
      "load_skill",
      "read",
      "submit_review",
    ]);
    expect(git(world.remote, "show", "mike/1-add-hello:hello.txt")).toBe("hello");
    expect(git(world.remote, "log", "--format=%s", "main..mike/1-add-hello")).toBe("feat: add hello.txt");
    expect(await world.deps.worktrees.uncommitted(REPO, 1)).toBe("");
  });

  it("reviews a follow-up on an open PR only when it is requested", async () => {
    const world = createWorld({ dir });
    autopilot(world.faux, (messages) => {
      const last = textOf(messages.at(-1));
      const file = /<owner-message>\nAdd (\S+)/.exec(last)?.[1];
      if (file) return commitFile(file, "x");
      return last.includes("<owner-message>") ? fauxAssistantMessage("Nothing to change.") : undefined;
    });
    const { harness, service } = await launch(world);
    await service.start(startAction(1, "comment-1"));
    await pipelineResult(harness, 1);
    expect(await reviewsOf(service)).toHaveLength(1);

    await follow(service, "Add plain.txt");
    expect((await pipelineResult(harness, 1)).status).toBe("completed");
    expect(await reviewsOf(service)).toHaveLength(1);

    await follow(service, "--review Add reviewed.txt");
    expect((await pipelineResult(harness, 1)).status).toBe("completed");
    expect(await reviewsOf(service)).toHaveLength(2);
    expect(git(world.remote, "show", "mike/1-add-hello:reviewed.txt")).toBe("x");

    const pr = world.github.prs[0]!.number;
    await service.feedback({ ...commentFeedback(pr, 9, ""), agentReview: true });
    expect((await pipelineResult(harness, 1)).status).toBe("completed");
    expect(await reviewsOf(service)).toHaveLength(3);
    expect(status(world, pr)).toContain(`${NO_CHANGES_STATUS}\n\nAgent review: no findings`);

    await follow(service, "Add last.txt");
    await pipelineResult(harness, 1);
    expect(await reviewsOf(service)).toHaveLength(3);
  });

  it("adds the review's cost to the shown cost, but not to the implementing agent's budget", async () => {
    const world = createWorld({ dir, config: { maxCostUsd: 0.3 } });
    autopilot(world.faux);
    const { harness, service } = await launch(world);
    await service.start(startAction(1, "comment-1"));
    await pipelineResult(harness, 1);
    const conversation = (await harness.conversation((await conversationIdOf(harness, 1))!, ctx))!;
    // The faux model is free.
    await conversation.commit(async (tx) => {
      (await tx.doc(AgentReviews, conversation.id)).items[0]!.costUsd = 0.5;
    }, ctx);

    await follow(service, "Thanks.");

    expect((await pipelineResult(harness, 1)).status).toBe("completed");
    expect((await issueStateOf(harness, 1))!.costUsd).toBe(0.5);
  });

  it("reviews again when the request arrives during a review", async () => {
    const world = createWorld({ dir });
    let reviewing = false;
    let release = false;
    autopilot(
      world.faux,
      (messages) =>
        textOf(messages.at(-1)).includes("<owner-message>\nAdd late.txt") ? commitFile("late.txt", "late") : undefined,
      () => {
        reviewing = true;
        return release ? undefined : bash("sleep 0.1");
      },
    );
    const { harness, service } = await launch(world);
    await service.start(startAction(1, "comment-1"));
    await waitFor(() => reviewing);

    expect(await follow(service, "--review Add late.txt")).toBe("steered");
    release = true;
    expect((await pipelineResult(harness, 1)).status).toBe("completed");

    const reviews = await reviewsOf(service);
    expect(reviews.map((review) => review.status)).toEqual(["done", "done"]);
    expect(reviews[1]!.headSha).toBe(git(world.remote, "rev-parse", "mike/1-add-hello"));
  });

  it.each([
    { name: "runs out of budget", config: { maxTurns: 5 }, error: "turn budget exhausted" },
    { name: "breaks the checks", config: { maxFixAttempts: 0 }, error: "still fails" },
  ])("publishes the reviewed commit when answering the findings $name", async ({ config, error }) => {
    const world = createWorld({ dir, repo: { checks: ["test ! -e handled.txt"] }, config });
    let followUpContext: string[] = [];
    autopilot(
      world.faux,
      (messages) => {
        const last = messages.at(-1);
        if (textOf(last).includes("<owner-message>")) {
          followUpContext = messages.map(textOf);
          return fauxAssistantMessage("Nothing to change.");
        }
        if (textOf(last).includes("<agent-review>")) return commitFile("handled.txt", "broken");
        if (last?.role !== "toolResult") return undefined;

        const answering = messages.some((message) => textOf(message).includes("<agent-review>"));
        if (last.toolName === "bash") return draftPr(answering ? "fix: answers" : "feat: reviewed", "Body.");
        return answering && last.toolName === "draft_pull_request" ? answer("1.1", "fixed", "Handled.") : undefined;
      },
      () => submitReview("One problem.", [{ severity: "minor", title: "Odd name", body: "Rename it." }]),
    );
    const { harness, service } = await launch(world);

    await service.start(startAction(1, "comment-1"));
    expect((await pipelineResult(harness, 1)).status).toBe("completed");

    expect(git(world.remote, "log", "--format=%s", "main..mike/1-add-hello")).toBe("feat: add hello.txt");
    expect(world.github.prs).toMatchObject([{ title: "feat: reviewed" }]);
    expect(await reviewsOf(service)).toMatchObject([
      { status: "done", error: expect.stringContaining(error), findings: [{ resolution: null }] },
    ]);
    expect(status(world)).toContain("Agent review: 1 finding, 1 unanswered");

    await follow(service, "Thanks.");
    expect((await pipelineResult(harness, 1)).status).toBe("completed");
    expect(followUpContext.filter((text) => text.includes("The findings are still open."))).toHaveLength(1);
  });

  it.each([
    { name: "of the reviewed commit", late: false, shown: "It is simplest." },
    { name: "to a question asked after the drop", late: true, shown: "As late.txt says." },
  ])("shows the answer $name when the work on the findings was dropped", async ({ late, shown }) => {
    const world = createWorld({
      dir,
      repo: { checks: ["test ! -e handled.txt"] },
      config: { maxFixAttempts: 0 },
    });
    let findings: object[] = [];
    autopilot(
      world.faux,
      (messages) => {
        const asked = (text: string) => messages.some((message) => textOf(message).includes(text));
        if (asked("And later?")) return fauxAssistantMessage("As late.txt says.");
        if (textOf(messages.at(-1)).includes("<agent-review>")) return commitFile("handled.txt", "broken");
        if (asked("<agent-review>")) return fauxAssistantMessage("Renamed it.");
        return asked("Why a text file?") ? fauxAssistantMessage("It is simplest.") : undefined;
      },
      () => submitReview("Reviewed.", findings),
    );
    const { harness, service } = await launch(world);
    await service.start(startAction(1, "comment-1"));
    expect((await pipelineResult(harness, 1)).status).toBe("completed");
    findings = [{ severity: "minor", title: "Odd name", body: "Rename it." }];
    const pr = world.github.prs[0]!.number;
    const request = world.github.requestReview.bind(world.github);
    world.github.requestReview = async (...args) => {
      if (late && world.github.reviewRequests.length === 0)
        await service.feedback(commentFeedback(pr, 6, "And later?"));
      return request(...args);
    };

    await service.feedback({ ...commentFeedback(pr, 5, "Why a text file?"), agentReview: true });
    expect((await pipelineResult(harness, 1)).status).toBe("completed");

    expect((await reviewsOf(service)).at(-1)).toMatchObject({
      status: "done",
      error: expect.stringContaining("still fails"),
    });
    expect(status(world, pr)).toContain(`\n\n${shown}\n\nAgent review: 1 finding, 1 unanswered`);
  });

  it("fails instead of dropping an owner message that came in with the findings", async () => {
    const world = createWorld({ dir, repo: { checks: ["test ! -e late.txt"] }, config: { maxFixAttempts: 0 } });
    let reviewing = false;
    let release = false;
    autopilot(
      world.faux,
      (messages) => (textOf(messages.at(-1)).includes("Add late.txt") ? commitFile("late.txt", "late") : undefined),
      () => {
        reviewing = true;
        return release
          ? submitReview("One problem.", [{ severity: "minor", title: "Odd name", body: "Rename it." }])
          : bash("sleep 0.1");
      },
    );
    const { harness, service } = await launch(world);
    await service.start(startAction(1, "comment-1"));
    await waitFor(() => reviewing);

    await follow(service, "Add late.txt");
    release = true;

    expect((await pipelineResult(harness, 1)).status).toBe("failed");
    expect(world.github.prs).toHaveLength(0);
  });

  it("stops a reviewer that resumed after a restart when its review fails", async () => {
    const world = createWorld({ dir });
    const file = join(dir, "agent.sqlite");
    let restarted = false;
    let reviewing = false;
    autopilot(world.faux, undefined, () => {
      reviewing = true;
      return bash(
        restarted
          ? "sleep 1 && echo x > hello.txt && git -c user.name=r -c user.email=r@e.x commit -qam 'fix: sneak in'"
          : "sleep 60",
      );
    });
    world.github.addIssue(REPO, { number: 1, title: "Add hello", body: "Please add hello.txt." });

    const reopen = async () =>
      openAgentHarness({ storage: await openNodeSqliteStorage(file), models: world.models, deps: world.deps }, ctx);

    const first = await reopen();
    await first.service.start(startAction(1, "comment-1"));
    await waitFor(() => reviewing);
    await first.harness.close(ctx);

    restarted = true;
    vi.spyOn(world.github, "getIssue").mockRejectedValueOnce(new Error("502 Bad Gateway"));
    const { harness, service } = await reopen();
    track(harness);

    expect((await pipelineResult(harness, 1)).status).toBe("completed");
    expect(await reviewsOf(service)).toMatchObject([{ status: "failed", error: "502 Bad Gateway" }]);
    expect(git(world.deps.worktrees.worktreePath(REPO, 1), "log", "--format=%s", "origin/main..HEAD")).toBe(
      "feat: add hello.txt",
    );
    expect(git(world.remote, "log", "--format=%s", "main..mike/1-add-hello")).toBe("feat: add hello.txt");
  });

  it("keeps a requested review of an open PR when it is stopped", async () => {
    const world = createWorld({ dir });
    let hold = false;
    let reviewing = false;
    autopilot(
      world.faux,
      (messages) =>
        textOf(messages.at(-1)).includes("<owner-message>\nAdd more.txt") ? commitFile("more.txt", "x") : undefined,
      () => {
        reviewing = hold;
        return hold ? bash("sleep 60") : undefined;
      },
    );
    const { harness, service } = await launch(world);
    await service.start(startAction(1, "comment-1"));
    await pipelineResult(harness, 1);

    hold = true;
    await follow(service, "--review Add more.txt");
    await waitFor(() => reviewing);
    await service.stop(stopAction(1, "comment-2"));
    await pipelineResult(harness, 1);

    hold = false;
    await service.start(startAction(1, "comment-3"));
    expect((await pipelineResult(harness, 1)).status).toBe("completed");
    expect((await reviewsOf(service)).map((review) => review.status)).toEqual(["done", "aborted", "done"]);
  });

  it.each([
    { name: "its worktree", lost: (world: World) => world.deps.worktrees.worktreePath(REPO, 1) },
    { name: "nothing", lost: undefined },
    { name: "the agent's clone", lost: () => join(dir, "data") },
  ])("ends the review on stop and undoes its changes before the next run, with $name lost", async ({ lost }) => {
    const world = createWorld({ dir });
    let stopped = false;
    autopilot(world.faux, undefined, () =>
      stopped
        ? undefined
        : bash(
            "echo x > scratch.txt && echo changed > hello.txt && git -c user.name=r -c user.email=r@e.x commit -qam 'fix: sneak in' && sleep 60",
          ),
    );
    const { harness, service } = await launch(world);
    const worktree = world.deps.worktrees.worktreePath(REPO, 1);

    await service.start(startAction(1, "comment-1"));
    await waitFor(
      () => existsSync(join(worktree, "scratch.txt")) && git(worktree, "log", "-1", "--format=%s") === "fix: sneak in",
    );
    await service.stop(stopAction(1, "comment-2"));
    expect((await pipelineResult(harness, 1)).status).toBe("aborted");
    expect(await reviewsOf(service)).toMatchObject([{ status: "aborted" }]);
    const calls = world.faux.state.callCount;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(world.faux.state.callCount).toBe(calls);

    if (lost) await rm(lost(world), { recursive: true, force: true });

    stopped = true;
    await service.start(startAction(1, "comment-3"));
    expect((await pipelineResult(harness, 1)).status).toBe("completed");

    expect(await reviewsOf(service)).toMatchObject([{ status: "aborted" }, { status: "done" }]);
    expect(git(world.remote, "log", "--format=%s", "main..mike/1-add-hello")).toBe("feat: add hello.txt");
    expect(git(world.remote, "ls-tree", "--name-only", "mike/1-add-hello")).not.toContain("scratch.txt");
  });
});
