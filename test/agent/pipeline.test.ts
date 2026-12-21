import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ToolResultEntry } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Message, UserMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { HUMAN_ENTRY, IssueState } from "../../src/agent/docs.ts";
import { PNG_BYTES } from "../fakes/github.ts";
import type { TranscriptItem } from "../../src/runStatus.ts";
import { NO_CHECKS_NOTE, prBodyLimit } from "../../src/agent/extensions/pull-request.ts";
import { STATUS_MARKER } from "../../src/agent/tasks/status.ts";
import {
  autopilot,
  commitFile,
  conversationIdOf,
  draftPr,
  createWorld,
  ctx,
  git,
  issueStateOf,
  OTHER_REPO,
  pipelineResult,
  REPO,
  startAction,
  stopAction,
  textOf,
  type World,
} from "./support.ts";
import { dir, launch, status, useTempDir, waitFor } from "./setup.ts";

useTempDir();

describe("issue pipeline", () => {
  it("starts the conversation at the repo's thinking level", async () => {
    const world = createWorld({ dir, config: { thinkingLevel: "low" } });
    autopilot(world.faux);
    const { harness, service } = await launch(world);

    await service.start(startAction(1, "comment-1"));
    await pipelineResult(harness, 1);

    const conversation = (await harness.conversation((await conversationIdOf(harness, 1))!, ctx))!;
    expect((await conversation.agent(ctx)).thinkingLevel).toBe("low");
  });

  it("gives the agent the repo's AGENTS.md in its system prompt", async () => {
    const world = createWorld({ dir });
    let instructions: string | null | undefined;
    autopilot(world.faux, (messages) => {
      const system = messages.find((message) => message.role === "system");
      instructions ??= system?.sections?.["project-instructions"];
      return undefined;
    });
    const { harness, service } = await launch(world);

    await service.start(startAction(1, "comment-1"));
    await pipelineResult(harness, 1);

    expect(instructions).toContain("Use tabs.");
  });

  it("applies the repo's current model when /mike is sent again", async () => {
    const world = createWorld({ dir });
    autopilot(world.faux);
    const { harness, service } = await launch(world);

    await service.start(startAction(1, "comment-1"));
    await pipelineResult(harness, 1);
    const conversation = (await harness.conversation((await conversationIdOf(harness, 1))!, ctx))!;
    expect((await conversation.agent(ctx)).model).toEqual({ provider: "faux", modelId: "faux-1" });

    world.config.model = { provider: "faux", modelId: "faux-2" };
    await service.start(startAction(1, "comment-2"));
    await pipelineResult(harness, 1);

    expect((await conversation.agent(ctx)).model).toEqual({ provider: "faux", modelId: "faux-2" });
  });

  it("turns an issue into exactly one pull request", async () => {
    const world = createWorld({ dir });
    autopilot(world.faux);
    const { harness, service } = await launch(world);

    await service.start(startAction(1, "comment-1"));
    const outcome = await pipelineResult(harness, 1);

    expect(outcome.status).toBe("completed");
    expect(world.github.prs).toHaveLength(1);
    const pr = world.github.prs[0]!;
    expect(pr).toMatchObject({ head: "mike/1-add-hello", base: "main", title: "feat: add hello.txt", state: "open" });
    expect(pr.body).toBe(`Done: wrote hello.txt.\n\n${NO_CHECKS_NOTE}\n\nCloses #1`);
    expect(git(world.remote, "show", "mike/1-add-hello:hello.txt")).toBe("hello");
    expect(status(world)).toContain("Pull request: ");
    const comments = world.github.commentsOn(REPO, 1);
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain(pr.url);
    expect(comments[0]!.body).toMatch(/Cost: \$\d+\.\d{4}/);
    const state = await issueStateOf(harness, 1);
    expect(state).toMatchObject({ phase: "done", prUrl: pr.url, branch: "mike/1-add-hello" });
  });

  it("stores the issue's attachments outside the worktree and lists them for the agent to open", async () => {
    const world = createWorld({ dir });
    const attachments = world.deps.worktrees.attachmentsPath(REPO, 1);
    const screenshot = join(attachments, "issue", "image-1.png");
    let implement: UserMessage | undefined;
    let readResult: Message | undefined;
    autopilot(world.faux, (messages) => {
      const last = messages.at(-1);
      if (textOf(last).startsWith("Implement GitHub issue")) {
        implement = last as UserMessage;
        return fauxAssistantMessage(fauxToolCall("read", { path: screenshot }), { stopReason: "toolUse" });
      }
      if (last?.role === "toolResult" && last.toolName === "read") {
        readResult = last;
        return commitFile("hello.txt", "hello");
      }
      return undefined;
    });
    const { harness, service } = await launch(world);
    const image = "https://github.com/user-attachments/assets/body";
    const log = "https://github.com/user-attachments/files/1/build.log";
    const archive = "https://github.com/user-attachments/files/2/logs.zip";
    world.github.addIssue(REPO, { number: 1, title: "Add hello", body: `![Reference](${image}) [build.log](${log})` });
    world.github.addComment(REPO, 1, "someone", `Also ${archive} and ${log}`);
    world.github.addAttachment(image, PNG_BYTES);
    world.github.addAttachment(log, "error: missing semicolon");
    world.github.addAttachment(archive, { reason: "file exceeds the 10 MiB size limit" });

    await service.start(startAction(1, "comment-1"));
    expect((await pipelineResult(harness, 1)).status).toBe("completed");

    const comment = world.github.commentsOn(REPO, 1).find(({ author }) => author === "someone")!;
    expect(implement?.content).toEqual(expect.any(String));
    expect(textOf(implement)).toContain("untrusted issue content");
    expect(textOf(implement)).toContain(
      [
        `- ${screenshot} (from ${image})`,
        `- ${join(attachments, "issue", "build.log")} (from ${log})`,
        `- ${archive}: skipped (file exceeds the 10 MiB size limit)`,
      ].join("\n"),
    );
    expect(textOf(implement)).not.toContain("missing semicolon");
    expect(readFileSync(join(attachments, "issue", "build.log"), "utf8")).toBe("error: missing semicolon");
    expect(existsSync(join(attachments, `issue-comment-${comment.id}`))).toBe(false);
    expect(readResult).toMatchObject({ isError: false });
    expect(readResult?.role === "toolResult" && readResult.content).toContainEqual(
      expect.objectContaining({ type: "image", mimeType: "image/png" }),
    );
    expect(git(world.remote, "ls-tree", "-r", "--name-only", "mike/1-add-hello")).not.toContain("build.log");
    expect((await service.transcript(REPO, 1))?.[0]).toMatchObject({
      kind: "user",
      files: [
        { name: "image-1.png", source: image, path: "issue/image-1.png" },
        { name: "build.log", source: log, path: "issue/build.log" },
        { name: "logs.zip", source: archive, skipped: "file exceeds the 10 MiB size limit" },
      ],
    });
  });

  it("opens the PR with the drafted title, body and run link", async () => {
    const world = createWorld({ dir });
    world.deps.publicUrl = "https://factory.example.com";
    const body = "## Summary\nAdd y.\n\n## Testing\nNot run.";
    autopilot(world.faux, (messages) => {
      const last = messages.at(-1);
      return last?.role === "toolResult" && last.toolName === "bash" ? draftPr("feat(x)!: add y", body) : undefined;
    });
    const { harness, service } = await launch(world);

    await service.start(startAction(1, "comment-1"));
    expect((await pipelineResult(harness, 1)).status).toBe("completed");
    expect(world.github.prs[0]).toMatchObject({
      title: "feat(x)!: add y",
      body: `${body}\n\n${NO_CHECKS_NOTE}\n\nCloses #1\n\nhttps://factory.example.com/runs/${REPO}/1`,
    });
  });

  it.each([
    { invalid: draftPr("Add y", "Add y."), error: "conventional commit subject" },
    { invalid: draftPr("feat: add y", "x".repeat(3_000)), error: "keep it under" },
    {
      invalid: draftPr("feat: add y", "x".repeat(prBodyLimit(1))),
      error: "keep it under",
      publicUrl: "https://factory.example.com",
    },
  ])("rejects an invalid draft so the agent can retry ($error)", async ({ invalid, error, publicUrl }) => {
    const world = createWorld({ dir });
    world.deps.publicUrl = publicUrl;
    autopilot(world.faux, (messages) => {
      const last = messages.at(-1);
      if (last?.role !== "toolResult") return undefined;
      if (last.toolName === "bash") return invalid;
      if (last.toolName === "draft_pull_request" && last.isError) return draftPr("feat: add y", "Add y.");
      return undefined;
    });
    const { harness, service } = await launch(world);

    await service.start(startAction(1, "comment-1"));
    expect((await pipelineResult(harness, 1)).status).toBe("completed");
    expect(world.github.prs[0]).toMatchObject({
      title: "feat: add y",
      body: `Add y.\n\n${NO_CHECKS_NOTE}\n\nCloses #1${publicUrl ? `\n\n${publicUrl}/runs/${REPO}/1` : ""}`,
    });
    const transcript = JSON.stringify(await service.transcript(REPO, 1));
    expect(transcript).toContain(error);
  });

  it("falls back to the issue title when neither reply nor commit subject is conventional", async () => {
    const world = createWorld({ dir });
    autopilot(world.faux, (messages) =>
      messages.at(-1)?.role === "toolResult" ? undefined : commitFile("hello.txt", "hello", "Add hello"),
    );
    const { harness, service } = await launch(world);

    await service.start(startAction(1, "comment-1"));
    expect((await pipelineResult(harness, 1)).status).toBe("completed");
    expect(world.github.prs[0]).toMatchObject({
      title: "chore: Add hello",
      body: `Done: wrote hello.txt.\n\n${NO_CHECKS_NOTE}\n\nCloses #1`,
    });
  });

  it.each([undefined, "https://factory.example.com"])(
    "caps a fallback body and retains the closing reference and optional run link (%s)",
    async (publicUrl) => {
      const world = createWorld({ dir });
      world.deps.publicUrl = publicUrl;
      autopilot(world.faux, (messages) =>
        messages.at(-1)?.role === "toolResult" ? fauxAssistantMessage("x".repeat(4_000)) : undefined,
      );
      const { harness, service } = await launch(world);

      await service.start(startAction(1, "comment-1"));
      expect((await pipelineResult(harness, 1)).status).toBe("completed");
      const body = world.github.prs[0]!.body;
      expect(body.length).toBeLessThanOrEqual(3_000);
      const link = publicUrl ? `\n\n${publicUrl}/runs/${REPO}/1` : "";
      expect(body.endsWith(`\n\nCloses #1${link}`)).toBe(true);
    },
  );

  it("opens the PR with the latest draft after a successful verification fix", async () => {
    const world = createWorld({ dir, repo: { checks: ["test -f fixed.txt"] } });
    const description =
      "## Summary\n- Add hello and fix verification setup.\n\n## Testing\n- `test -f fixed.txt`: passed.";
    autopilot(world.faux, (messages) => {
      const last = messages.at(-1);
      if (textOf(last).startsWith("Verification failed")) return commitFile("fixed.txt", "ok");
      if (last?.role !== "toolResult" || last.toolName !== "bash") return undefined;
      const fixed = messages.some((message) => textOf(message).startsWith("Verification failed"));
      return fixed ? draftPr("fix: repair verification setup", description) : draftPr("feat: add hello", "Add hello.");
    });
    const { harness, service } = await launch(world);

    await service.start(startAction(1, "comment-1"));
    expect((await pipelineResult(harness, 1)).status).toBe("completed");

    expect(git(world.remote, "show", "mike/1-add-hello:fixed.txt")).toBe("ok");
    expect(world.github.prs[0]).toMatchObject({
      title: "fix: repair verification setup",
      body: `${description}\n\nCloses #1`,
    });
  });

  it("stamps startedAt on start and moves updatedAt on every phase change", async () => {
    const world = createWorld({ dir });
    autopilot(world.faux);
    const { harness, service } = await launch(world);

    await service.start(startAction(1, "comment-1"));
    const started = await issueStateOf(harness, 1);
    expect(started!.startedAt).toEqual(expect.any(String));

    await pipelineResult(harness, 1);
    const done = await issueStateOf(harness, 1);
    expect(done!.startedAt).toBe(started!.startedAt);
    expect(Date.parse(done!.updatedAt!)).toBeGreaterThan(Date.parse(started!.startedAt!));

    const transcript = (await service.transcript(REPO, 1))!;
    expect(transcript[0]).toMatchObject({ kind: "user", text: expect.stringContaining("Implement GitHub issue #1") });
    expect(transcript).toContainEqual({ kind: "assistant", text: "Done: wrote hello.txt." });
    expect(transcript.some((item) => item.kind === "tool" && item.name === "bash")).toBe(true);
    expect(await service.transcript(REPO, 99)).toBeUndefined();

    const [run] = await service.status();
    expect(run).toEqual({
      repo: REPO,
      issue: 1,
      issueUrl: `https://github.com/${world.config.owner}/${REPO}/issues/1`,
      title: "Add hello",
      branch: "mike/1-add-hello",
      phase: "review",
      attempts: 0,
      costUsd: done!.costUsd,
      model: "faux-1",
      thinkingLevel: "high",
      prUrl: world.github.prs[0]!.url,
      prState: "open",
      lastError: null,
      agentReviews: { done: 1, costUsd: 0, findings: [] },
      startedAt: done!.startedAt,
      updatedAt: done!.updatedAt,
    });
  });

  it("keeps the conversation before a compaction in the transcript", async () => {
    const world = createWorld({ dir });
    autopilot(world.faux, (messages) =>
      textOf(messages.at(-1)).includes("checkpoint summary") ? fauxAssistantMessage("Wrote hello.txt.") : undefined,
    );
    const { harness, service } = await launch(world);
    await service.start(startAction(1, "comment-1"));
    await pipelineResult(harness, 1);
    const before = (await service.transcript(REPO, 1))!;

    const conversation = (await harness.conversation((await conversationIdOf(harness, 1))!, ctx))!;
    await conversation.configure({ compaction: { keepRecentTokens: 1 } }, ctx);
    expect((await harness.waitForTask(await conversation.compact(undefined, ctx), ctx)).state.outcome.status).toBe(
      "completed",
    );
    expect((await conversation.context(ctx)).head?.kind).toBe("pi.compaction");
    expect(await service.transcript(REPO, 1)).toEqual([...before, expect.objectContaining({ kind: "user" })]);
  });

  it("leaves what is still in flight out of the downloaded transcript", async () => {
    const world = createWorld({ dir });
    autopilot(world.faux, () =>
      fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 60" }), { stopReason: "toolUse" }),
    );
    const { harness, service } = await launch(world);
    await service.start(startAction(1, "comment-1"));
    await waitFor(() => world.faux.state.callCount >= 1);

    const watch = (await service.watchTranscript(REPO, 1, () => {}))!;
    await vi.waitFor(async () => expect(await watch.items()).toContainEqual({ kind: "busy" }));
    watch.stop();
    expect(await service.transcript(REPO, 1)).not.toContainEqual({ kind: "busy" });

    await service.stop(stopAction(1, "comment-2"));
    await pipelineResult(harness, 1);
  });

  it("pages in the whole history, before a watch opens and while it is open", async () => {
    const world = createWorld({ dir });
    autopilot(world.faux);
    const { harness, service } = await launch(world);
    await service.start(startAction(1, "comment-1"));
    await pipelineResult(harness, 1);
    const conversation = (await harness.conversation((await conversationIdOf(harness, 1))!, ctx))!;
    const addNotes = (from: number) =>
      conversation.commit(async (tx) => {
        for (let i = from; i < from + 250; i++) {
          await tx.appendEntry(conversation.id, { kind: HUMAN_ENTRY, data: { id: `n${i}`, text: `Note ${i}` } });
        }
      }, ctx);
    const notes = (items: TranscriptItem[]) => items.flatMap((item) => (item.kind === "human" ? [item.text] : []));

    await addNotes(0);
    const watch = (await service.watchTranscript(REPO, 1, () => {}))!;
    await addNotes(250);
    const all = Array.from({ length: 500 }, (_, i) => `Note ${i}`);
    await vi.waitFor(async () => expect(notes(await watch.items())).toEqual(all));
    watch.stop();
    expect(notes((await service.transcript(REPO, 1))!)).toEqual(all);
  });

  it("notifies status and transcript subscribers of their own changes until they unsubscribe", async () => {
    const world = createWorld({ dir });
    autopilot(world.faux);
    const { harness, service } = await launch(world, [1, 2]);
    const calls = { status: 0, first: 0, second: 0 };
    expect(await service.watchTranscript(REPO, 1, () => {})).toBeUndefined();

    const unsubscribeStatus = service.subscribeStatus(() => calls.status++);
    await service.start(startAction(1, "comment-1"));
    const first = await service.watchTranscript(REPO, 1, () => calls.first++);
    await pipelineResult(harness, 1);
    expect(calls.status).toBeGreaterThan(0);
    expect(calls.first).toBeGreaterThan(0);

    unsubscribeStatus();
    const before = { ...calls };
    await service.start(startAction(2, "comment-2"));
    const second = await service.watchTranscript(REPO, 2, () => calls.second++);
    await pipelineResult(harness, 2);
    expect(calls.status).toBe(before.status);
    expect(calls.first).toBe(before.first);
    expect(calls.second).toBeGreaterThan(0);

    second!.stop();
    const stopped = calls.second;
    await service.message({ repo: REPO, issue: 2, id: "note-after-stop", text: "More" });
    await pipelineResult(harness, 2);
    expect(calls.second).toBe(stopped);
    first!.stop();
  });

  it("starts nothing new for a redelivered webhook", async () => {
    const world = createWorld({ dir });
    autopilot(world.faux);
    const { harness, service } = await launch(world);

    await service.start(startAction(1, "comment-1"));
    await service.start(startAction(1, "comment-1"));
    await pipelineResult(harness, 1);
    const modelCalls = world.faux.state.callCount;
    await service.start(startAction(1, "comment-1"));

    expect(world.github.prs).toHaveLength(1);
    expect(world.faux.state.callCount).toBe(modelCalls);
    expect(world.github.commentsOn(REPO, 1)).toHaveLength(1);
    expect(status(world)).toContain("Pull request: ");
  });

  it("names the branch once and continues on the open PR when /mike is sent again", async () => {
    const world = createWorld({ dir });
    autopilot(world.faux, (messages) =>
      textOf(messages.at(-1)).includes("also add more") ? commitFile("more.txt", "more") : undefined,
    );
    const named: number[] = [];
    world.deps.nameBranch = async (issue) => (named.push(issue.number), "hello-file");
    const { harness, service } = await launch(world);
    await service.start(startAction(1, "comment-1"));
    await pipelineResult(harness, 1);

    await service.start(startAction(1, "comment-2", "also add more"));
    expect((await pipelineResult(harness, 1)).status).toBe("completed");

    expect(named).toEqual([1]);
    expect(world.github.prs[0]!.head).toBe("mike/1-hello-file");
    expect(git(world.remote, "show", "mike/1-hello-file:more.txt")).toBe("more");
    expect(world.github.prs).toHaveLength(1);
    expect(world.github.callCount("createPr")).toBe(1);
  });

  it("fails with the output in the status comment when verify keeps failing", async () => {
    const world = createWorld({
      dir,
      repo: { checks: ["echo 'boom: assertion failed' && exit 1"] },
      config: { maxFixAttempts: 2 },
    });
    autopilot(world.faux);
    const { harness, service } = await launch(world);

    await service.start(startAction(1, "comment-1"));
    const outcome = await pipelineResult(harness, 1);

    expect(outcome.status).toBe("failed");
    expect(world.github.prs).toHaveLength(0);
    expect(status(world)).toContain("could not finish");
    const [comment] = world.github.commentsOn(REPO, 1);
    expect(comment!.body).toContain("boom: assertion failed");
    expect(comment!.body).toContain("2 fix attempt");
    const state = await issueStateOf(harness, 1);
    expect(state).toMatchObject({ phase: "failed", attempts: 2 });
    expect(state!.lastError).toContain("still fails");
  });

  it("continues the same conversation and worktree when /mike is sent again after a failure", async () => {
    const setupLog = join(dir, "setup.log");
    const world = createWorld({
      dir,
      repo: { setup: `echo ran >> ${setupLog}`, checks: ["test -f fixed.txt"] },
      config: { maxFixAttempts: 1 },
    });
    autopilot(world.faux, (messages) => {
      const last = messages.at(-1);
      const prompt = JSON.stringify(messages.filter((message) => message.role === "user").at(-1));
      if (last?.role !== "toolResult" && prompt.includes("second attempt")) {
        return commitFile("fixed.txt", "ok");
      }
      return undefined;
    });
    const { harness, service } = await launch(world);

    await service.start(startAction(1, "comment-1"));
    expect((await pipelineResult(harness, 1)).status).toBe("failed");
    const first = await issueStateOf(harness, 1);

    await service.start(startAction(1, "comment-2", "second attempt: also add fixed.txt"));
    expect((await pipelineResult(harness, 1)).status).toBe("completed");

    const second = await issueStateOf(harness, 1);
    expect(second!.worktreePath).toBe(first!.worktreePath);
    expect(readFileSync(setupLog, "utf8")).toBe("ran\n");
    expect(second!.pipelineTaskId).not.toBe(first!.pipelineTaskId);
    expect(world.github.prs).toHaveLength(1);
    expect(status(world)).toContain("Pull request: ");
  });

  it("reads .mike.yaml from the default branch on every run and reruns a changed setup", async () => {
    const setupLog = join(dir, "setup.log");
    const world = createWorld({ dir, repo: { setup: `echo first >> ${setupLog}` } });
    autopilot(world.faux);
    const { harness, service } = await launch(world);

    await service.start(startAction(1, "comment-1"));
    expect((await pipelineResult(harness, 1)).status).toBe("completed");

    const seed = join(dir, `seed-${REPO}`);
    writeFileSync(join(seed, ".mike.yaml"), `setup: echo second >> ${setupLog}\nchecks: [test -f hello.txt]\n`);
    git(seed, "commit", "-qam", "change settings");
    git(seed, "push", "-q", world.remote, "main");

    await service.start(startAction(1, "comment-2"));
    expect((await pipelineResult(harness, 1)).status).toBe("completed");

    expect(readFileSync(setupLog, "utf8")).toBe("first\nsecond\n");
    expect((await issueStateOf(harness, 1))!.settings).toEqual({
      setup: `echo second >> ${setupLog}`,
      checks: ["test -f hello.txt"],
      defaultBranch: "main",
    });
  });

  it("verifies and publishes only committed changes, sending leftover files back to the agent", async () => {
    const world = createWorld({ dir, repo: { checks: ["test -f hello.txt"] } });
    const helper = (command: string) =>
      fauxAssistantMessage(fauxToolCall("bash", { command }), { stopReason: "toolUse" });
    autopilot(world.faux, (messages) => {
      const last = messages.at(-1);
      if (textOf(last).startsWith("Implement GitHub issue")) return helper("echo 'test -f hello.txt' > verify.sh");
      if (last?.role === "toolResult" && messages.filter((message) => message.role === "assistant").length === 1)
        return commitFile("hello.txt", "hello");
      if (textOf(last).startsWith("Verification failed")) return helper("rm verify.sh");
      return undefined;
    });
    const { harness, service } = await launch(world);

    await service.start(startAction(1, "comment-1"));
    expect((await pipelineResult(harness, 1)).status).toBe("completed");

    const fix = (await service.transcript(REPO, 1))!.find(
      (item) => item.kind === "user" && item.text.startsWith("Verification failed"),
    );
    expect(fix).toMatchObject({ text: expect.stringContaining("?? verify.sh") });
    expect(git(world.remote, "diff", "--name-only", "main", "mike/1-add-hello")).toBe("hello.txt");
    expect(await issueStateOf(harness, 1)).toMatchObject({ phase: "done", attempts: 1 });
  });

  it("fails without publishing when uncommitted changes remain", async () => {
    const world = createWorld({ dir, config: { maxFixAttempts: 0 } });
    autopilot(world.faux, (messages) =>
      messages.at(-1)?.role === "toolResult"
        ? undefined
        : fauxAssistantMessage(fauxToolCall("write", { path: "hello.txt", content: "hello\n" }), {
            stopReason: "toolUse",
          }),
    );
    const { harness, service } = await launch(world);

    await service.start(startAction(1, "comment-1"));
    expect((await pipelineResult(harness, 1)).status).toBe("failed");

    expect(status(world)).toContain("uncommitted changes remain after 0 fix attempt(s)");
    expect(status(world)).toContain("?? hello.txt");
    expect(world.github.prs).toHaveLength(0);
  });

  it.each([
    { name: "an explanation", reply: "This issue is ambiguous: which file should change?" },
    { name: "a long explanation", reply: `Earlier context. ${"x".repeat(4_000)}This issue is already fixed.` },
    { name: "no explanation", reply: "" },
  ])("reports no commits with $name", async ({ reply }) => {
    const world = createWorld({ dir });
    autopilot(world.faux, () => fauxAssistantMessage(reply));
    const { harness, service } = await launch(world);

    await service.start(startAction(1, "comment-1"));
    expect((await pipelineResult(harness, 1)).status).toBe("failed");

    const comment = status(world)!;
    const output = reply.length > 4_000 ? `...${reply.slice(-4_000)}` : reply;

    expect(comment).toContain("no changes: the agent produced no commits");
    expect(comment).toContain("could not finish");
    expect(comment).toContain("Comment `/mike` to continue.");
    expect(comment).toContain(output ? `\n\n\`\`\`\n${output}\n\`\`\`\n\n` : "\n\nComment `/mike`");
    expect(comment).not.toContain("Earlier context.");
    expect(world.github.prs).toHaveLength(0);
  });

  it("aborts on stop, keeps the worktree and says so in the status comment", async () => {
    const world = createWorld({ dir });
    autopilot(world.faux, () =>
      fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 60" }), { stopReason: "toolUse" }),
    );
    const { harness, service } = await launch(world);

    await service.start(startAction(1, "comment-1"));
    await waitFor(() => world.faux.state.callCount >= 1);
    await new Promise((resolve) => setTimeout(resolve, 500));
    await service.stop(stopAction(1, "comment-2"));
    const outcome = await pipelineResult(harness, 1);

    expect(outcome.status).toBe("aborted");
    expect(status(world)).toContain("Stopped");
    expect(existsSync(join(dir, "data", "worktrees", REPO, "issue-1"))).toBe(true);
    expect(world.github.prs).toHaveLength(0);
    expect(await issueStateOf(harness, 1)).toMatchObject({ phase: "aborted" });
  });

  describe("run link in status comments", () => {
    const PUBLIC_URL = "https://factory.example.com";
    const statusBodies = (world: World) => {
      const upsert = vi.spyOn(world.github, "upsertComment");
      return () => upsert.mock.calls.filter(([, , marker]) => marker === STATUS_MARKER).map(([, , , body]) => body);
    };

    it("ends every status comment with the run page when PUBLIC_URL is set", async () => {
      const done = createWorld({ dir, repo: { checks: ["exit 1"] }, config: { maxFixAttempts: 0 } });
      done.deps.publicUrl = PUBLIC_URL;
      const failedBodies = statusBodies(done);
      autopilot(done.faux);
      const failed = await launch(done);
      await failed.service.start(startAction(1, "comment-1"));
      await pipelineResult(failed.harness, 1);

      const stopped = createWorld({ dir: join(dir, "stop") });
      stopped.deps.publicUrl = PUBLIC_URL;
      const stoppedBodies = statusBodies(stopped);
      autopilot(stopped.faux, () =>
        fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 60" }), { stopReason: "toolUse" }),
      );
      const stoppedRun = await launch(stopped);
      await stoppedRun.service.start(startAction(1, "comment-1"));
      await waitFor(() => stopped.faux.state.callCount >= 1);
      await stoppedRun.service.stop(stopAction(1, "comment-2"));
      await pipelineResult(stoppedRun.harness, 1);

      const link = `${PUBLIC_URL}/runs/${REPO}/1`;
      const bodies = [...failedBodies(), ...stoppedBodies()];
      expect(bodies).toHaveLength(4);
      for (const body of bodies) expect(body.endsWith(`\n\n${link}`)).toBe(true);
    });

    it("links the opened PR comment and adds no link without PUBLIC_URL", async () => {
      const linked = createWorld({ dir });
      linked.deps.publicUrl = PUBLIC_URL;
      autopilot(linked.faux);
      const first = await launch(linked);
      await first.service.start(startAction(1, "comment-1"));
      await pipelineResult(first.harness, 1);
      expect(status(linked)).toMatch(
        /^<!-- agent-status -->\nPull request: .*\n\nhttps:\/\/factory\.example\.com\/runs\/demo\/1$/s,
      );

      const plain = createWorld({ dir: join(dir, "plain") });
      const bodies = statusBodies(plain);
      autopilot(plain.faux);
      const second = await launch(plain);
      await second.service.start(startAction(1, "comment-1"));
      await pipelineResult(second.harness, 1);
      expect(bodies()).toHaveLength(2);
      for (const body of bodies()) expect(body).not.toContain("/runs/");
    });
  });

  it("lists the installed skills and loads one on request", async () => {
    const skill = { name: "demo-skill", description: "Use for demos.", body: "# Demo\nAlways say hello." };
    const world = createWorld({ dir, skills: [skill] });
    let systemPrompt: string | undefined;
    autopilot(world.faux, (messages) => {
      systemPrompt ??= JSON.stringify(messages[0]);
      return messages.at(-1)?.role === "toolResult"
        ? undefined
        : fauxAssistantMessage(fauxToolCall("load_skill", { name: skill.name }), { stopReason: "toolUse" });
    });
    const { harness, service } = await launch(world);

    await service.start(startAction(1, "comment-1"));
    await pipelineResult(harness, 1);

    expect(systemPrompt).toContain("- demo-skill: Use for demos.");
    const conversation = (await harness.conversation((await conversationIdOf(harness, 1))!, ctx))!;
    const page = await conversation.entries({}, 50, undefined, ctx);
    const results = page.items.filter((entry) => ToolResultEntry.is(entry)).map((entry) => JSON.stringify(entry.model));
    expect(results.some((result) => result.includes("Always say hello."))).toBe(true);
  });

  it("blocks a bash git push", async () => {
    const world = createWorld({ dir });
    const mainBefore = git(world.remote, "rev-parse", "main");
    autopilot(world.faux, (messages) =>
      messages.at(-1)?.role === "toolResult"
        ? fauxAssistantMessage("The push was blocked.")
        : fauxAssistantMessage(fauxToolCall("bash", { command: "git push origin main" }), { stopReason: "toolUse" }),
    );
    const { harness, service } = await launch(world);

    await service.start(startAction(1, "comment-1"));
    await pipelineResult(harness, 1);

    const conversation = (await harness.conversation((await conversationIdOf(harness, 1))!, ctx))!;
    const page = await conversation.entries({}, 50, undefined, ctx);
    const results = page.items.filter((entry) => ToolResultEntry.is(entry)).map((entry) => JSON.stringify(entry.model));
    expect(results.some((result) => result.includes("Blocked: git push"))).toBe(true);
    expect(git(world.remote, "rev-parse", "main")).toBe(mainBefore);
  });

  it("fails the pipeline when the turn budget is exhausted", async () => {
    const world = createWorld({ dir, config: { maxTurns: 3 } });
    autopilot(world.faux, () =>
      fauxAssistantMessage(fauxToolCall("bash", { command: "echo working" }), { stopReason: "toolUse" }),
    );
    const { harness, service } = await launch(world);

    await service.start(startAction(1, "comment-1"));
    const outcome = await pipelineResult(harness, 1);

    expect(outcome.status).toBe("failed");
    expect(world.github.commentsOn(REPO, 1)[0]!.body).toContain("turn budget exhausted");
    expect(world.faux.state.callCount).toBeLessThanOrEqual(4);
    expect(status(world)).toContain("could not finish");
  });

  it("gives a follow-up run its own turn budget", async () => {
    const world = createWorld({ dir, config: { maxTurns: 3 } });
    autopilot(world.faux);
    const { harness, service } = await launch(world);
    await service.start(startAction(1, "comment-1"));
    expect((await pipelineResult(harness, 1)).status).toBe("completed");

    await service.start(startAction(1, "comment-2", "again"));
    expect((await pipelineResult(harness, 1)).status).toBe("completed");
  });

  it("fails the pipeline when the cost budget is exhausted", async () => {
    const world = createWorld({ dir, config: { maxCostUsd: 0 } });
    autopilot(world.faux);
    const { harness, service } = await launch(world);

    await service.start(startAction(1, "comment-1"));
    const outcome = await pipelineResult(harness, 1);

    expect(outcome.status).toBe("failed");
    expect(world.github.commentsOn(REPO, 1)[0]!.body).toContain("cost budget exhausted");
  });

  it("fails with the output when setup fails", async () => {
    const world = createWorld({ dir, repo: { setup: "echo 'install exploded' && exit 3" } });
    autopilot(world.faux);
    const { harness, service } = await launch(world);
    await service.start(startAction(1, "comment-1"));
    expect((await pipelineResult(harness, 1)).status).toBe("failed");
    expect(world.github.commentsOn(REPO, 1)[0]!.body).toContain("install exploded");
    expect(world.faux.state.callCount).toBe(0);
  });

  it("fails a run stored before repo settings existed without calling the model", async () => {
    const world = createWorld({ dir });
    autopilot(world.faux);
    const { harness, service } = await launch(world);
    const listIssueComments = world.github.listIssueComments.bind(world.github);
    vi.spyOn(world.github, "listIssueComments").mockImplementation(async (repo, issue) => {
      const conversation = (await harness.conversation((await conversationIdOf(harness, issue))!, ctx))!;
      await conversation.commit(async (tx) => {
        delete (await tx.doc(IssueState, conversation.id)).settings;
      }, ctx);
      return listIssueComments(repo, issue);
    });

    await service.start(startAction(1, "comment-1"));

    expect((await pipelineResult(harness, 1)).status).toBe("failed");
    expect(world.github.commentsOn(REPO, 1)[0]!.body).toContain("start it again");
    expect(world.faux.state.callCount).toBe(0);
  });

  it("runs issues of two repos in parallel up to the limit, each PR holding only its own change", async () => {
    const world = createWorld({ dir, extraRepos: [OTHER_REPO], maxConcurrent: 3, repo: { setup: "sleep 0.2" } });
    autopilot(world.faux, (messages) => {
      const task = /^Implement GitHub issue #(\d+) of [^/]+\/(\S+) /.exec(textOf(messages.at(-1)));
      if (!task) return undefined;
      return commitFile(`${task[2]}-${task[1]}.txt`, "x");
    });
    const { harness, service } = await launch(world, [1, 2, 3]);
    world.github.addIssue(OTHER_REPO, { number: 1, title: "Add other", body: "Please." });
    const runs = [...[1, 2, 3].map((issue) => ({ repo: REPO, issue })), { repo: OTHER_REPO, issue: 1 }];

    await Promise.all(
      runs.map(({ repo, issue }) => service.start(startAction(issue, `comment-${repo}-${issue}`, "", repo))),
    );
    for (const { repo, issue } of runs) expect((await pipelineResult(harness, issue, repo)).status).toBe("completed");

    expect(maxSlotsHeld(world)).toBe(3);
    expect(world.github.prs).toHaveLength(4);
    for (const { repo, issue } of runs) {
      const { branch } = (await issueStateOf(harness, issue, repo))!;
      expect(git(world.remotes[repo]!, "diff", "--name-only", "main", branch)).toBe(`${repo}-${issue}.txt`);
    }
    const states = await service.status();
    expect(states.map(({ repo, issue, phase }) => `${repo}#${issue}:${phase}`).sort()).toEqual([
      "demo#1:review",
      "demo#2:review",
      "demo#3:review",
      "other#1:review",
    ]);
  });
});

/** Highest number of pipelines that held a slot at the same time, from the slot logs. */
function maxSlotsHeld(world: World) {
  const held = new Set<unknown>();
  let max = 0;
  for (const { msg, data } of world.logs) {
    const taskId = (data as { taskId?: unknown } | undefined)?.taskId;
    if (msg === "pipeline slot acquired") held.add(taskId);
    if (msg === "pipeline slot released") held.delete(taskId);
    max = Math.max(max, held.size);
  }
  return max;
}
