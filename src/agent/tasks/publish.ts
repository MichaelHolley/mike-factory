import type { Context } from "@earendil-works/chord/context";
import { tail } from "../../text.ts";
import { IssueNotes, type IssueStateValue, REVIEW_ONLY, ReviewReplies, type RunSettings } from "../docs.ts";
import { lastAssistantText } from "../extensions/guards.ts";
import { closingRef, CONVENTIONAL_TITLE, NO_CHECKS_NOTE, prBodyLimit } from "../extensions/pull-request.ts";
import { runUrl } from "../runUrl.ts";
import { MAX_COMMENT_OUTPUT_CHARS } from "./prompts.ts";
import { isFromGitHub, reviewsOf } from "./runState.ts";
import type { CrashOnce, Log, PipelineDeps, PipelineInput, Rt } from "./types.ts";

/** The pull request's title and body, and the agent's replies to review comments. */
export function createPublishing(
  deps: Pick<PipelineDeps, "github" | "worktrees" | "publicUrl">,
  log: Log,
  crashOnce: CrashOnce,
) {
  const { github, worktrees } = deps;

  /**
   * The agent's last reply about the published work. When `publishReviewed` dropped the agent's answers to a review's
   * findings, that is the reply from before the review, unless a later message sent the run on from there.
   */
  const finalReply = async (rt: Rt, context: Context, { requestId }: Pick<PipelineInput, "requestId">) => {
    const { messages } = await rt.context(rt.conversationId, context);
    const notes = (await rt.snapshot(IssueNotes, rt.conversationId, context))?.items ?? [];
    const review = (await reviewsOf(rt, context)).findLast((item) => item.requestId === requestId);

    // Only `publishReviewed` leaves an error on a review that is done.
    if (review?.status !== "done" || !review.error) return lastAssistantText(messages);

    if (notes.some(({ deliveredAt }) => deliveredAt && deliveredAt > review.startedAt))
      return lastAssistantText(messages);

    const reviewedAt = Date.parse(review.startedAt);

    return lastAssistantText(messages.filter(({ timestamp }) => timestamp < reviewedAt));
  };

  /** Title and body for creating or updating the PR, from the agent's draft or, failing that, its commit and reply. */
  const prContent = async (
    rt: Rt,
    context: Context,
    input: PipelineInput,
    state: IssueStateValue | undefined,
    settings: RunSettings,
  ) => {
    const { repo, issue } = input;
    const subject = state?.prTitle ?? (await worktrees.latestCommitSubject(repo, issue, state?.branch ?? ""));
    const title = CONVENTIONAL_TITLE.test(subject) ? subject : `chore: ${(await github.getIssue(repo, issue)).title}`;

    const body = state?.prBody ?? (await finalReply(rt, context, input));

    const note = settings.checks.length > 0 ? "" : `${NO_CHECKS_NOTE}\n\n`;
    const link = runUrl(deps.publicUrl, repo, issue);
    const limit = prBodyLimit(issue, link);
    const clipped = body.length > limit ? tail(body, limit - 3) : body;
    const footer = [closingRef(issue), link].filter(Boolean).join("\n\n");

    return { title, body: `${clipped ? `${clipped}\n\n` : ""}${note}${footer}` };
  };

  /**
   * Posts each unposted draft reply, settling drafts for comments the PR does not have; the marker counts earlier replies
   * to the same comment, so a rerun skips it.
   */
  const postReplies = async (rt: Rt, context: Context, repo: string, pr: number) => {
    const items = (await rt.snapshot(ReviewReplies, rt.conversationId, context))?.items ?? [];

    for (const [index, reply] of items.entries()) {
      if (reply.postedAt) continue;

      const earlier = items.slice(0, index).filter(({ commentId }) => commentId === reply.commentId).length;
      const marker = `agent-reply:${reply.commentId}:${earlier}`;

      const posted = await github.replyToReviewComment(repo, pr, reply.commentId, marker, reply.body);

      if (!posted)
        log("reply skipped: pull request has no such review comment", { repo, pr, commentId: reply.commentId });

      await crashOnce("report:replied", rt, context);

      await rt.commit(async (tx) => {
        const item = (await tx.doc(ReviewReplies, rt.conversationId)).items[index];
        if (item) Object.assign(item, { postedAt: new Date().toISOString(), ...(!posted && { skipped: true }) });

        return undefined;
      }, context);
    }
  };

  /**
   * Where the run's answers are: `inline` when it posted replies in review threads, `text` for the final reply when that
   * answers the owner. Reads only stored state, so a rerun of `report` after the replies went out decides the same.
   */
  const answersOf = async (
    rt: Rt,
    context: Context,
    input: PipelineInput,
    state: IssueStateValue | undefined,
    unchanged: boolean,
  ) => {
    const startedAt = state?.startedAt ?? "";
    const replies = (await rt.snapshot(ReviewReplies, rt.conversationId, context))?.items ?? [];
    const notes = (await rt.snapshot(IssueNotes, rt.conversationId, context))?.items ?? [];

    const inline = replies.some(({ postedAt, skipped }) => postedAt && postedAt >= startedAt && !skipped);

    const asked = notes.filter(
      (note) => isFromGitHub(note) && note.deliveredAt && note.deliveredAt >= startedAt && note.text !== REVIEW_ONLY,
    );

    // Without inline comments, the answer is in the final reply, even when another review in the run got inline replies.
    const answersPr = asked.some(({ review }) => !inline || !review?.comments.length);
    const answersIssue = unchanged && input.instructions !== "";

    if (!(state?.statusOn ? answersPr : answersIssue)) return { inline, text: "" };

    return { inline, text: tail(await finalReply(rt, context, input), MAX_COMMENT_OUTPUT_CHARS) };
  };

  return { prContent, postReplies, answersOf };
}
