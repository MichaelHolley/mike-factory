import { posix } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ConversationHandle, SubmissionId } from "@earendil-works/pi-durable";
import { HUMAN_ENTRY, IssueNotes, IssueState, type Note } from "../docs.ts";
import { runBudgetBreach } from "../extensions/guards.ts";
import { attachedFiles, type AttachmentSource, noteFolder, placeAttachments } from "./attachments.ts";
import { promptOf } from "./prompts.ts";
import { envOf, hasPendingNotes, pendingNotes, settingsOf } from "./runState.ts";
import { type Log, PipelineFailure, type PipelineDeps, type Rt, type Run } from "./types.ts";

const NOTE_POLL_MS = 2_000;

/** The owner's own text in a note; earlier replies in review threads can come from anyone, so their files stay out. */
const noteSource = (note: Note): AttachmentSource => ({
  folder: noteFolder(note.id),
  texts: [note.text, note.review?.body ?? "", ...(note.review?.comments.map(({ body }) => body) ?? [])],
  taken: note.files?.map(({ name }) => name),
});

const noteRequestId = (note: Note) => `note:${note.id}${note.tries ? `:${note.tries}` : ""}`;

/** True once `idle` resolves, false after `ms`; rejects when `signal` aborts. */
const idleWithin = (idle: Promise<void>, ms: number, signal: AbortSignal) => {
  const timer = new AbortController();

  return Promise.race([
    idle.then(() => true),
    sleep(ms, false, { signal: AbortSignal.any([signal, timer.signal]) }),
  ]).finally(() => timer.abort());
};

/** A steer withdrawn before the agent saw it is pending again, under a fresh request ID. */
export const requeueWithdrawnNotes = (rt: Rt, context: Context) =>
  rt.commit(async (tx) => {
    const notes = await tx.doc(IssueNotes, rt.conversationId);

    const records = await Promise.all(
      notes.items.map((note) => tx.submissionByRequest(rt.conversationId, noteRequestId(note))),
    );

    notes.items.forEach((note, index) => {
      const record = records[index];
      if (record?.type !== "input" || record.status !== "unanswered" || record.entry) return;

      note.deliveredAt = null;
      note.tries = (note.tries ?? 0) + 1;
    });

    return undefined;
  }, context);

/** Talking to the issue's agent: placing attachments, delivering owner notes and waiting for the agent to finish. */
export function createConversation(deps: Pick<PipelineDeps, "config" | "github" | "worktrees">, log: Log) {
  const { github, worktrees } = deps;

  const place = async (rt: Rt, context: Context, run: Run, sources: AttachmentSource[]) =>
    placeAttachments(
      github,
      await envOf(rt, context),
      context,
      run.repo,
      worktrees.attachmentsPath(run.repo, run.issue),
      sources,
    );

  /**
   * Submits each pending note in the commit that marks it delivered, so the agent never has a note shown as pending. Its
   * linked files are placed first, next to its uploads; a crash before the commit places them again.
   */
  const deliverNotes = async (rt: Rt, conversation: ConversationHandle, context: Context, run: Run) => {
    const ids: SubmissionId[] = [];
    const root = worktrees.attachmentsPath(run.repo, run.issue);

    for (const note of pendingNotes(await rt.snapshot(IssueNotes, rt.conversationId, context))) {
      const uploads = note.files ?? [];
      const attachments = await place(rt, context, run, [noteSource(note)]);
      const files = [...uploads, ...attachedFiles(attachments)];
      const listed = [...uploads.map(({ path }) => ({ path: posix.join(root, path) })), ...attachments];

      const draft = {
        type: "input",
        content: promptOf(note, listed),
        whenBusy: "steer",
        requestId: noteRequestId(note),
        entry: {
          kind: HUMAN_ENTRY,
          data: {
            id: note.id,
            text: note.text,
            ...(note.review && { review: note.review }),
            ...(files.length > 0 && { files }),
          },
        },
      } as const;

      await rt.commit(async (tx) => {
        const item = (await tx.doc(IssueNotes, rt.conversationId)).items.find(({ id }) => id === note.id);
        if (!item) return undefined;

        ids.push(await conversation.admit(tx, draft));
        item.deliveredAt = new Date().toISOString();

        return undefined;
      }, context);

      log("note delivered", { taskId: rt.taskId, id: note.id });
    }

    return ids;
  };

  /**
   * Submits `prompt`, if any, then feeds pending notes into the agent's work until it is idle with none left.
   * Waiting for idle also covers a model run resumed after a crash, so a rerun phase never moves on while the agent edits.
   */
  const converse = async (
    rt: Rt,
    context: Context,
    run: Run,
    prompt?: { content: string; requestId: string; entry?: { kind: string; data: JsonValue } },
  ) => {
    settingsOf(await rt.snapshot(IssueState, rt.conversationId, context));

    const conversation = await rt.conversation(rt.conversationId, context);
    if (!conversation) throw new Error("issue conversation is missing");

    const ids = prompt ? [(await conversation.submit({ type: "input", ...prompt }, context)).id] : [];

    let idle: Promise<void> | undefined;

    for (;;) {
      const delivered = await deliverNotes(rt, conversation, context, run);
      ids.push(...delivered);
      if (delivered.length > 0) idle = undefined;

      idle ??= conversation.waitForIdle(context);
      if ((await idleWithin(idle, NOTE_POLL_MS, rt.signal)) && !(await hasPendingNotes(rt, context))) break;
    }

    const reasons: string[] = [];

    await rt.commit(async (tx) => {
      for (const record of await Promise.all(ids.map((id) => tx.submission(id))))
        if (record?.status !== "done") reasons.push(record?.reason ?? "unknown");

      return undefined;
    }, context);

    if (reasons.length === 0) return;

    const messages = (await rt.context(rt.conversationId, context)).messages;
    const breach = await runBudgetBreach(rt, rt.conversationId, messages, context, deps.config);
    throw new PipelineFailure(breach || `the model run ended without an answer (${reasons[0]})`);
  };

  return { place, converse };
}
