import type { Context } from "@earendil-works/chord/context";
import { tail } from "../../text.ts";
import { type IssueStateValue, ReviewReplies, type RunSettings } from "../docs.ts";
import { lastAssistantText } from "../extensions/guards.ts";
import { closingRef, CONVENTIONAL_TITLE, NO_CHECKS_NOTE, prBodyLimit } from "../extensions/pull-request.ts";
import { runUrl } from "../runUrl.ts";
import type { CrashOnce, Log, PipelineDeps, Rt, Run } from "./types.ts";

/** The pull request's title and body, and the agent's replies to review comments. */
export function createPublishing(
  deps: Pick<PipelineDeps, "github" | "worktrees" | "publicUrl">,
  log: Log,
  crashOnce: CrashOnce,
) {
  const { github, worktrees } = deps;

  /** Title and body for creating or updating the PR, from the agent's draft or, failing that, its commit and reply. */
  const prContent = async (
    rt: Rt,
    context: Context,
    { repo, issue }: Run,
    state: IssueStateValue | undefined,
    settings: RunSettings,
  ) => {
    const subject = state?.prTitle ?? (await worktrees.latestCommitSubject(repo, issue, state?.branch ?? ""));
    const title = CONVENTIONAL_TITLE.test(subject) ? subject : `chore: ${(await github.getIssue(repo, issue)).title}`;

    const body = state?.prBody ?? lastAssistantText((await rt.context(rt.conversationId, context)).messages);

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

      if (!(await github.replyToReviewComment(repo, pr, reply.commentId, marker, reply.body)))
        log("reply skipped: pull request has no such review comment", { repo, pr, commentId: reply.commentId });

      await crashOnce("report:replied", rt, context);

      await rt.commit(async (tx) => {
        const item = (await tx.doc(ReviewReplies, rt.conversationId)).items[index];
        if (item) item.postedAt = new Date().toISOString();

        return undefined;
      }, context);
    }
  };

  return { prContent, postReplies };
}
