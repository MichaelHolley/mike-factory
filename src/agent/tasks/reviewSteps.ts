import type { Context } from "@earendil-works/chord/context";
import { configure } from "@earendil-works/pi-durable";
import type { WorktreeInfo } from "../../contracts.ts";
import { messageOf } from "../../errors.ts";
import {
  type AgentReviewItem,
  AgentReviews,
  asConversationId,
  DROPPED_ENTRY,
  IssueNotes,
  IssueState,
  ReviewScope,
} from "../docs.ts";
import { runBudgetBreach } from "../extensions/guards.ts";
import { droppedPrompt, reviewerPrompt } from "./agentReview.ts";
import { pendingNotes, reviewCostUsd, reviewsOf, settingsOf, spentCostUsd } from "./runState.ts";
import type { CrashOnce, Log, PipelineDeps, PipelineInput, PipelineState, Rt, Run } from "./types.ts";

/** The agent review's lifecycle: whether a run needs one, running the reviewer, and cleaning up after it. */
export function createReviewSteps(
  deps: Pick<PipelineDeps, "config" | "github" | "worktrees" | "reviewer">,
  log: Log,
  crashOnce: CrashOnce,
) {
  const { github, worktrees } = deps;

  /** A run that will open a PR is reviewed once; `--review` asks for a review at any time. */
  const needsReview = async (rt: Rt, context: Context, { repo, issue, requestId }: PipelineInput) => {
    const state = await rt.snapshot(IssueState, rt.conversationId, context);
    const branch = state?.branch ?? "";

    if ((await worktrees.commitsAhead(repo, issue, branch, settingsOf(state).defaultBranch)) === 0) return false;

    if (state?.reviewRequested) return true;

    if ((await reviewsOf(rt, context)).some((review) => review.requestId === requestId)) return false;

    return (await github.findOpenPr(repo, branch)) === undefined;
  };

  /** The run's unfinished review, or a new one; a rerun after a crash finds the one it created. */
  const openReview = async (rt: Rt, context: Context, { repo, issue, requestId }: PipelineInput) => {
    const reviews = await reviewsOf(rt, context);
    const running = reviews.find(({ status }) => status === "running");
    if (running) return running;

    const state = await rt.snapshot(IssueState, rt.conversationId, context);
    const { reviewModel, reviewThinkingLevel } = deps.config;

    const started = {
      id: reviews.length + 1,
      requestId,
      status: "running",
      headSha: await worktrees.headSha(repo, issue, state?.branch ?? ""),
      model: reviewModel.modelId,
      summary: null,
      findings: [],
      error: null,
      costUsd: 0,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      needsRestore: true,
      draft: { prTitle: state?.prTitle ?? null, prBody: state?.prBody ?? null },
    } satisfies Omit<AgentReviewItem, "conversationId">;

    let review: AgentReviewItem | undefined;

    await rt.commit(async (tx) => {
      const { id } = await tx.createConversation({ ownership: { kind: "task", taskId: rt.taskId } });
      await configure(tx, id, { ...deps.reviewer, model: reviewModel, thinkingLevel: reviewThinkingLevel });
      (await tx.doc(ReviewScope, id)).parent = rt.conversationId;

      review = { ...started, conversationId: id };
      (await tx.doc(AgentReviews, rt.conversationId)).items.push(structuredClone(review));

      // A note that arrived since `verify` may carry the request, which is then about the changes it leads to.
      if (pendingNotes(await tx.doc(IssueNotes, rt.conversationId)).length === 0)
        (await tx.doc(IssueState, rt.conversationId)).reviewRequested = false;

      return undefined;
    }, context);

    if (!review) throw new Error("the review was not stored");

    log("agent review started", { repo, issue, id: review.id });
    return review;
  };

  /** Runs the reviewer until it submits. Resolves with why there is no review, if so. */
  const runReviewer = async (rt: Rt, context: Context, input: PipelineInput, review: AgentReviewItem) => {
    const { repo, issue, instructions } = input;
    const conversationId = asConversationId(review.conversationId);

    const reviewer = await rt.conversation(conversationId, context);
    const state = await rt.snapshot(IssueState, rt.conversationId, context);
    if (!reviewer || !state) throw new Error("the review's conversation is missing");

    const [data, comments] = await Promise.all([github.getIssue(repo, issue), github.listIssueComments(repo, issue)]);

    const content = reviewerPrompt({
      owner: deps.config.owner,
      repo,
      defaultBranch: settingsOf(state).defaultBranch,
      issue: data,
      comments,
      instructions,
      notes: (await rt.snapshot(IssueNotes, rt.conversationId, context))?.items ?? [],
      attachmentsPath: worktrees.attachmentsPath(repo, issue),
      state,
      earlier: await reviewsOf(rt, context),
    });

    const submission = await reviewer.submit({ type: "input", content, requestId: "review" }, context);
    await crashOnce("agent-review:submitted", rt, context);
    const settled = await submission.wait(context);

    const submitted = (await reviewsOf(rt, context)).find(({ id }) => id === review.id)?.summary != null;
    if (submitted) return null;

    const { messages } = await rt.context(conversationId, context);
    const breach = await runBudgetBreach(rt, conversationId, messages, context, deps.config);

    return breach || `the reviewer ended without submitting a review (${settled.reason ?? settled.status})`;
  };

  const stopReviewer = async (rt: Rt, context: Context, { conversationId }: AgentReviewItem) =>
    (await rt.conversation(asConversationId(conversationId), context))?.abort(context);

  /**
   * Reviews the run's change and moves the run on: to `revise` with the findings, if any, or for a pending note,
   * otherwise to `publish`. The worktree is put back to the reviewed commit, whatever the reviewer left in it.
   */
  const review = async (rt: Rt, context: Context, input: PipelineInput) => {
    const { repo, issue } = input;

    const started = await openReview(rt, context, input);

    const error = await runReviewer(rt, context, input, started).catch(async (error) => {
      if (rt.signal.aborted) throw error;

      // After a restart the reviewer resumes on its own, so it can still be working in the worktree.
      await stopReviewer(rt, context, started);

      return messageOf(error);
    });

    const branch = (await rt.snapshot(IssueState, rt.conversationId, context))?.branch ?? "";
    await worktrees.restore(repo, issue, branch, started.headSha);

    const ownCostUsd = await spentCostUsd(rt, context);
    const costUsd = await spentCostUsd(rt, context, asConversationId(started.conversationId));

    await rt.commit(async (tx) => {
      const { items } = await tx.doc(AgentReviews, rt.conversationId);
      const item = items.find(({ id }) => id === started.id);
      if (!item) throw new Error(`review ${started.id} is missing`);

      const now = new Date().toISOString();
      const outcome = item.summary === null ? { status: "failed", error } : { status: "done", error: null };
      Object.assign(item, { ...outcome, costUsd, finishedAt: now, needsRestore: false });

      let next: PipelineState = { phase: "publish" };
      if (pendingNotes(await tx.doc(IssueNotes, rt.conversationId)).length > 0) next = { phase: "revise" };
      if (item.findings.length > 0) next = { phase: "revise", review: item.id };

      Object.assign(await tx.doc(IssueState, rt.conversationId), {
        phase: next.phase,
        costUsd: ownCostUsd + reviewCostUsd(items),
        updatedAt: now,
      });

      return { status: "running", checkpoint: next };
    }, context);

    log("agent review ended", { repo, issue, id: started.id, error });
  };

  /**
   * Ends a review whose run stopped or failed around it. The next run reviews the change instead, and its `prepare`
   * undoes what this review left in the worktree.
   */
  const closeReview = async (rt: Rt, context: Context, status: "failed" | "aborted", error: string) => {
    const running = (await reviewsOf(rt, context)).find((item) => item.status === "running");
    if (!running) return;

    await stopReviewer(rt, context, running);
    const costUsd = await spentCostUsd(rt, context, asConversationId(running.conversationId));

    await rt.commit(async (tx) => {
      const item = (await tx.doc(AgentReviews, rt.conversationId)).items.find(({ id }) => id === running.id);
      if (item) Object.assign(item, { status, error, costUsd, finishedAt: new Date().toISOString() });

      (await tx.doc(IssueState, rt.conversationId)).reviewRequested = true;

      return undefined;
    }, context);
  };

  /** Undoes what a review that ended early left in the worktree. A branch created since then has none of it. */
  const undoReview = async (rt: Rt, context: Context, run: Run, worktree: WorktreeInfo) => {
    const left = (await reviewsOf(rt, context)).find(({ needsRestore }) => needsRestore);
    if (!left) return;

    if (worktree.branchKept) await worktrees.restore(run.repo, run.issue, worktree.branch, left.headSha);

    await rt.commit(async (tx) => {
      const item = (await tx.doc(AgentReviews, rt.conversationId)).items.find(({ id }) => id === left.id);
      if (item) item.needsRestore = false;

      return undefined;
    }, context);
  };

  /**
   * Publishes the reviewed commit, which passed the checks, when the agent fails to answer the findings: a review never
   * costs the run its PR. Returns false when there is no such commit or the owner asked for more since the review.
   */
  const publishReviewed = async (rt: Rt, context: Context, { requestId }: PipelineInput, reason: string) => {
    const last = (await reviewsOf(rt, context)).findLast((item) => item.requestId === requestId);
    if (last?.status !== "done" || last.findings.length === 0) return false;

    const conversation = await rt.conversation(rt.conversationId, context);
    if (!conversation) throw new Error("issue conversation is missing");

    let published = false;

    await rt.commit(async (tx) => {
      const notes = (await tx.doc(IssueNotes, rt.conversationId)).items;
      if (notes.some(({ deliveredAt }) => !deliveredAt || deliveredAt > last.startedAt)) return undefined;

      const item = (await tx.doc(AgentReviews, rt.conversationId)).items.find(({ id }) => id === last.id);
      if (!item) return undefined;

      item.error = reason;
      for (const finding of item.findings) finding.resolution = null;

      await conversation.admit(tx, {
        type: "write",
        requestId: `agent-review:${last.id}:dropped`,
        entry: {
          kind: DROPPED_ENTRY,
          model: [{ role: "user", content: droppedPrompt(reason), timestamp: Date.now() }],
        },
      });

      Object.assign(await tx.doc(IssueState, rt.conversationId), {
        ...item.draft,
        phase: "publish",
        updatedAt: new Date().toISOString(),
      });

      published = true;

      return { status: "running", checkpoint: { phase: "publish", restoreTo: item.headSha } };
    }, context);

    return published;
  };

  return { needsReview, review, closeReview, undoReview, publishReviewed };
}
