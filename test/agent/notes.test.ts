import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vitest";
import { PNG_BYTES } from "../fakes/github.ts";
import { NO_CHECKS_NOTE } from "../../src/agent/extensions/pull-request.ts";
import { STATUS_MARKER, WORKING_STATUS } from "../../src/agent/tasks/status.ts";
import {
  autopilot,
  commitFile,
  draftPr,
  createWorld,
  git,
  issueStateOf,
  pipelineResult,
  REPO,
  startAction,
  stopAction,
  textOf,
} from "./support.ts";
import { dir, launch, useTempDir, waitFor } from "./setup.ts";

useTempDir();

describe("owner messages", () => {
  const message = (text: string, id = randomUUID()) => ({ repo: REPO, issue: 1, id, text });
  const sleepCall = fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 3" }), { stopReason: "toolUse" });

  it("steers a message into the running turn and still opens one PR", async () => {
    const world = createWorld({ dir });
    autopilot(world.faux, (messages) => {
      const last = textOf(messages.at(-1));
      if (last.startsWith("Implement GitHub issue")) return sleepCall;
      if (last.includes("<owner-message>\nPlease commit hello.txt")) return commitFile("hello.txt", "hello");
      return messages.at(-1)?.role === "toolResult" ? undefined : fauxAssistantMessage("Waiting.");
    });
    const { harness, service } = await launch(world);
    expect(await service.message(message("Please commit hello.txt"))).toBe("not_found");

    await service.start(startAction(1, "comment-1"));
    await waitFor(() => world.faux.state.callCount >= 1);
    expect(await service.message(message("Please commit hello.txt"))).toBe("steered");
    expect(await service.transcript(REPO, 1)).toContainEqual({
      kind: "human",
      text: "Please commit hello.txt",
      pending: true,
    });
    expect((await pipelineResult(harness, 1)).status).toBe("completed");

    expect(world.github.prs).toHaveLength(1);
    expect(git(world.remote, "show", "mike/1-add-hello:hello.txt")).toBe("hello");
    const transcript = (await service.transcript(REPO, 1))!;
    const sleep = transcript.findIndex((item) => item.kind === "tool" && item.summary === "sleep 3");
    expect(transcript[sleep + 1]).toEqual({ kind: "human", text: "Please commit hello.txt" });
    expect(JSON.stringify(transcript)).not.toContain("<owner-message>");
  });

  it("keeps a steer withdrawn by a stop pending and delivers it with the next message", async () => {
    const world = createWorld({ dir });
    autopilot(world.faux, (messages) => {
      const last = textOf(messages.at(-1));
      if (last.startsWith("Implement GitHub issue"))
        return fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 60" }), { stopReason: "toolUse" });
      if (last.includes("<owner-message>\nPlease commit hello.txt")) return commitFile("hello.txt", "hello");
      return undefined;
    });
    const { harness, service } = await launch(world);

    await service.start(startAction(1, "comment-1"));
    await waitFor(() => world.faux.state.callCount >= 1);
    await service.message(message("Please commit hello.txt"));
    await waitFor(() => world.logs.some(({ msg }) => msg === "note delivered"));
    await service.stop(stopAction(1, "comment-2"));
    expect((await pipelineResult(harness, 1)).status).toBe("aborted");
    expect(await service.transcript(REPO, 1)).toContainEqual({
      kind: "human",
      text: "Please commit hello.txt",
      pending: true,
    });

    expect(await service.message(message("Thanks."))).toBe("started");
    expect((await pipelineResult(harness, 1)).status).toBe("completed");
    expect(git(world.remote, "show", "mike/1-add-hello:hello.txt")).toBe("hello");
    const humans = (await service.transcript(REPO, 1))!.filter((item) => item.kind === "human");
    expect(humans).toEqual([
      { kind: "human", text: "Please commit hello.txt" },
      { kind: "human", text: "Thanks." },
    ]);
  });

  it("fails the phase with the budget breach when a message's run ends without an answer", async () => {
    const world = createWorld({ dir, config: { maxTurns: 3 } });
    autopilot(world.faux, (messages) =>
      messages.some((m) => textOf(m).includes("<owner-message>\nKeep going"))
        ? fauxAssistantMessage(fauxToolCall("bash", { command: "true" }), { stopReason: "toolUse" })
        : undefined,
    );
    const { harness, service } = await launch(world);
    await service.start(startAction(1, "comment-1"));
    expect((await pipelineResult(harness, 1)).status).toBe("completed");

    expect(await service.message(message("Keep going"))).toBe("started");
    expect((await pipelineResult(harness, 1)).status).toBe("failed");
    expect((await issueStateOf(harness, 1))!.lastError).toContain("turn budget exhausted");
  });

  it("continues a finished run on the same branch and updates its PR, retaining one run link", async () => {
    const world = createWorld({ dir });
    world.deps.publicUrl = "https://factory.example.com";
    autopilot(world.faux, (messages) => {
      const last = messages.at(-1);
      if (textOf(last).includes("<owner-message>")) return commitFile("more.txt", "more");
      const followUp = messages.some((m) => textOf(m).includes("<owner-message>"));
      if (followUp && last?.role === "toolResult" && last.toolName === "bash")
        return draftPr("feat: add hello and more", "Adds more.");
      return undefined;
    });
    const { harness, service } = await launch(world);
    await service.start(startAction(1, "comment-1"));
    await pipelineResult(harness, 1);
    const first = await issueStateOf(harness, 1);

    const id = randomUUID();
    expect(await service.message(message("Add more.txt", id))).toBe("started");
    expect((await pipelineResult(harness, 1)).status).toBe("completed");
    expect(await service.message(message("Add more.txt", id))).toBe("started");

    expect((await issueStateOf(harness, 1))!.pipelineTaskId).not.toBe(first!.pipelineTaskId);
    expect(git(world.remote, "show", "mike/1-add-hello:more.txt")).toBe("more");
    expect(world.github.callCount("createPr")).toBe(1);
    expect(world.github.callCount("updatePr")).toBe(1);
    expect(world.github.prs[0]).toMatchObject({
      title: "feat: add hello and more",
      body: `Adds more.\n\n${NO_CHECKS_NOTE}\n\nCloses #1\n\nhttps://factory.example.com/runs/${REPO}/1`,
    });
    const prompts = (await service.transcript(REPO, 1))!.filter(
      (item) => item.kind === "user" && item.text.startsWith("Implement GitHub issue"),
    );
    expect(prompts).toHaveLength(1);
  });

  it("stores uploads in the note's folder and lists them, beside a linked file of the same name", async () => {
    const world = createWorld({ dir });
    let prompt = "";
    autopilot(world.faux, (messages) => {
      if (textOf(messages.at(-1)).includes("The repository owner sent a message")) prompt = textOf(messages.at(-1));
      return undefined;
    });
    const { harness, service } = await launch(world);
    await service.start(startAction(1, "comment-1"));
    await pipelineResult(harness, 1);

    const link = "https://github.com/user-attachments/files/1/build.log";
    world.github.addAttachment(link, "linked");
    const id = randomUUID();
    const files = [
      { name: "build.log", bytes: new TextEncoder().encode("uploaded") },
      { name: "shot.png", bytes: PNG_BYTES },
    ];

    expect(await service.message({ ...message(`See ${link}`, id), files })).toBe("started");
    expect((await pipelineResult(harness, 1)).status).toBe("completed");

    const folder = join(world.deps.worktrees.attachmentsPath(REPO, 1), `note-${id}`);
    expect(readFileSync(join(folder, "build.log"), "utf8")).toBe("uploaded");
    expect(readFileSync(join(folder, "build-2.log"), "utf8")).toBe("linked");
    expect(prompt).toContain(
      [
        `- ${join(folder, "build.log")}`,
        `- ${join(folder, "shot.png")}`,
        `- ${join(folder, "build-2.log")} (from ${link})`,
      ].join("\n"),
    );
    expect(prompt).not.toContain("uploaded");
    expect((await service.transcript(REPO, 1))?.find((item) => item.kind === "human")).toMatchObject({
      files: [
        { name: "build.log", source: "upload", path: `note-${id}/build.log` },
        { name: "shot.png", source: "upload", path: `note-${id}/shot.png` },
        { name: "build-2.log", source: link, path: `note-${id}/build-2.log` },
      ],
    });
  });

  it("sends a fresh fix prompt when a revision breaks the checks after an earlier fix", async () => {
    const checksLog = join(dir, "checks.log");
    const world = createWorld({
      dir,
      repo: { checks: [`echo run >> ${checksLog} && sleep 1 && test -f fixed.txt && test ! -f broken.txt`] },
      config: { maxFixAttempts: 1 },
    });
    const removeBroken = fauxAssistantMessage(
      fauxToolCall("bash", {
        command: "git rm -q broken.txt && git -c user.name=a -c user.email=a@e.x commit -qm 'fix: remove broken.txt'",
      }),
      { stopReason: "toolUse" },
    );
    autopilot(world.faux, (messages) => {
      const last = textOf(messages.at(-1));
      const revised = messages.some((m) => textOf(m).includes("<owner-message>"));
      if (last.startsWith("Verification failed")) return revised ? removeBroken : commitFile("fixed.txt", "ok");
      if (last.includes("<owner-message>")) return commitFile("broken.txt", "x");
      return undefined;
    });
    const { harness, service } = await launch(world);

    await service.start(startAction(1, "comment-1"));
    await waitFor(() => existsSync(checksLog) && readFileSync(checksLog, "utf8") === "run\nrun\n");
    expect(await service.message(message("Add broken.txt"))).toBe("steered");
    expect((await pipelineResult(harness, 1)).status).toBe("completed");

    const fixes = (await service.transcript(REPO, 1))!.filter(
      (item) => item.kind === "user" && item.text.startsWith("Verification failed"),
    );
    expect(fixes).toHaveLength(2);
    expect(git(world.remote, "ls-tree", "--name-only", "mike/1-add-hello")).not.toContain("broken.txt");
  });

  it("marks the status as working again when a message arrives after the PR link is posted", async () => {
    const world = createWorld({ dir });
    autopilot(world.faux, (messages) =>
      textOf(messages.at(-1)).includes("<owner-message>") ? commitFile("late.txt", "late") : undefined,
    );
    const { harness, service } = await launch(world);
    const statuses: string[] = [];
    const upsert = world.github.upsertComment.bind(world.github);
    world.github.upsertComment = async (repo, issue, marker, body) => {
      await upsert(repo, issue, marker, body);
      if (marker !== STATUS_MARKER) return;
      statuses.push(body.startsWith("Pull request:") ? "pr" : body);
      if (statuses.join() === `${WORKING_STATUS},pr`)
        expect(await service.message(message("Add late.txt"))).toBe("steered");
    };

    await service.start(startAction(1, "comment-1"));
    expect((await pipelineResult(harness, 1)).status).toBe("completed");

    expect(statuses).toEqual([WORKING_STATUS, "pr", WORKING_STATUS, "pr"]);
    expect(git(world.remote, "show", "mike/1-add-hello:late.txt")).toBe("late");
  });

  it("revises and verifies again when a message arrives while checks run", async () => {
    const checksLog = join(dir, "checks.log");
    const world = createWorld({ dir, repo: { checks: [`echo run >> ${checksLog} && sleep 1`] } });
    autopilot(world.faux, (messages) =>
      textOf(messages.at(-1)).includes("<owner-message>") ? commitFile("revised.txt", "ok") : undefined,
    );
    const { harness, service } = await launch(world);

    await service.start(startAction(1, "comment-1"));
    await waitFor(() => existsSync(checksLog));
    expect(await service.message(message("Add revised.txt"))).toBe("steered");
    expect((await pipelineResult(harness, 1)).status).toBe("completed");

    expect(readFileSync(checksLog, "utf8")).toBe("run\nrun\n");
    expect(git(world.remote, "show", "mike/1-add-hello:revised.txt")).toBe("ok");
    expect(world.github.prs).toHaveLength(1);
  });
});
