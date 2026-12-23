import type { Context } from "@earendil-works/chord/context";
import { defineTask, type NextTaskState } from "@earendil-works/pi-durable";
import { parseRepoSettings, REPO_SETTINGS_FILE } from "../../config.ts";
import { branchName } from "../../contracts.ts";
import { messageOf, requestOf } from "../../errors.ts";
import { tail } from "../../text.ts";
import { titleBranchNamer } from "../branchNamer.ts";
import { IssueNotes, IssueState, PROMPT_ENTRY, type IssueStateValue, type RunSettings } from "../docs.ts";
import { lastAssistantText } from "../extensions/guards.ts";
import { reviewUrl } from "../runUrl.ts";
import { createSlots } from "../slots.ts";
import { findingsPrompt, reviewLine } from "./agentReview.ts";
import { attachedFiles } from "./attachments.ts";
import { firstFailure, runCommand } from "./checks.ts";
import { createConversation, requeueWithdrawnNotes } from "./conversation.ts";
import { failureComment, fixPrompt, implementPrompt } from "./prompts.ts";
import { createPublishing } from "./publish.ts";
import { createReviewSteps } from "./reviewSteps.ts";
import { hasPendingNotes, pendingNotes, reviewsOf, settingsOf, shownCostUsd, spentCostUsd } from "./runState.ts";
import {
  ANSWERED_STATUS,
  NO_CHANGES_STATUS,
  PUSHED_STATUS,
  statusTarget,
  upsertStatus,
  WORKING_STATUS,
} from "./status.ts";
import {
  type Handler,
  type PhaseName,
  PipelineFailure,
  type PipelineDeps,
  type PipelineInput,
  type PipelineResult,
  type PipelineState,
  type Rt,
  type Running,
} from "./types.ts";

export const DEFAULT_MAX_CONCURRENT = 3;
const MAX_CHECKPOINT_OUTPUT_CHARS = 8_000;

/** Builds the `issue.pipeline` task. Every phase can rerun from its top after a crash. */
export function createIssuePipeline(deps: PipelineDeps) {
  const { github, worktrees } = deps;
  const log = deps.log ?? (() => {});
  const nameBranch = deps.nameBranch ?? titleBranchNamer;
  const slots = createSlots(deps.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);

  const crashOnce = async (phase: string, rt: Rt, context: Context) => {
    if (deps.crashAt !== phase || (await rt.memo(`crash:${phase}`, context)) !== undefined) return;

    await rt.memo(`crash:${phase}`, true, context);
    log("CRASH_AT: exiting", { phase });
    process.exit(137);
  };

  const { place, converse } = createConversation(deps, log);
  const { prContent, postReplies, answersOf } = createPublishing(deps, log, crashOnce);
  const reviews = createReviewSteps(deps, log, crashOnce);

  /** Read from the trusted mirror's default branch, never the agent's branch, so an agent PR can't change its own run. */
  const loadSettings = async (rt: Rt, context: Context, repo: string, defaultBranch: string) => {
    const source = await worktrees.trustedFile(repo, defaultBranch, REPO_SETTINGS_FILE);

    let settings: RunSettings;

    try {
      settings = { ...parseRepoSettings(source ?? ""), defaultBranch };
    } catch (error) {
      throw new PipelineFailure(messageOf(error));
    }

    await rt.commit(async (tx) => {
      (await tx.doc(IssueState, rt.conversationId)).settings = settings;
      return undefined;
    }, context);

    return settings;
  };

  /**
   * The issue's branch, renamed when only the remote still has it, as after a closed PR. Committed before the worktree
   * exists, so a rerun after a crash reuses the name.
   */
  const chooseBranch = async (rt: Rt, context: Context, repo: string, issue: number, current?: string) => {
    const named = current || branchName(issue, await nameBranch(await github.getIssue(repo, issue)));

    const openPr = (await github.findOpenPr(repo, named)) !== undefined;
    const branch = openPr ? named : await worktrees.availableBranch(repo, issue, named);

    if (branch !== current) {
      await rt.commit(async (tx) => {
        (await tx.doc(IssueState, rt.conversationId)).branch = branch;
        return undefined;
      }, context);

      log("branch named", { repo, issue, branch });
    }

    return { branch, openPr };
  };

  /** With `reviseOnNotes`, a note that is still pending at commit time sends the run to `revise` instead. */
  const advance = async (
    rt: Rt,
    context: Context,
    next: NextTaskState<PipelineState, PipelineResult>,
    patch: Partial<IssueStateValue>,
    reviseOnNotes = false,
  ) => {
    await rt.commit(async (tx) => {
      if (reviseOnNotes && pendingNotes(await tx.doc(IssueNotes, rt.conversationId)).length > 0) {
        next = { status: "running", checkpoint: { phase: "revise" } };
        patch = { phase: "revise" };
      }

      const doc = (await tx.doc(IssueState, rt.conversationId)) as Record<string, unknown>;
      for (const [key, value] of Object.entries({ ...patch, updatedAt: new Date().toISOString() })) doc[key] = value;

      return next;
    }, context);

    if (next.status === "terminal") {
      slots.release(rt.taskId);
      log("pipeline slot released", { taskId: rt.taskId });
    }
  };

  const go = (rt: Rt, context: Context, checkpoint: PipelineState, patch: Partial<IssueStateValue> = {}) =>
    advance(rt, context, { status: "running", checkpoint }, { phase: checkpoint.phase, ...patch });

  const step =
    <P extends PhaseName>(phase: P, body: (task: Running<P>, rt: Rt, context: Context) => Promise<void>): Handler<P> =>
    async (task, rt, context) => {
      await slots.acquire(rt.taskId, rt.signal);
      log("pipeline slot acquired", { taskId: rt.taskId, phase, repo: task.input.repo, issue: task.input.issue });

      try {
        await crashOnce(phase, rt, context);
        await body(task, rt, context);
      } catch (error) {
        if (rt.signal.aborted) throw error;

        log("pipeline phase failed", {
          phase,
          repo: task.input.repo,
          issue: task.input.issue,
          error: messageOf(error),
          ...requestOf(error),
        });

        const answering = phase === "revise" || phase === "verify" || phase === "fix";

        const failure = error instanceof PipelineFailure ? error : undefined;

        if (answering && failure && (await reviews.publishReviewed(rt, context, task.input, failure.message))) return;

        const output = failure?.output ?? null;
        await go(rt, context, { phase: "failed", reason: messageOf(error), output }, { lastError: messageOf(error) });
      }
    };

  return defineTask<PipelineInput, PipelineState, PipelineResult, object>({
    name: "issue.pipeline",
    version: 1,
    initial: () => ({ phase: "queued" }),
    phases: {
      queued: step("queued", async (_task, rt, context) => {
        await go(rt, context, { phase: "prepare" });
      }),

      prepare: step("prepare", async (task, rt, context) => {
        const { repo, issue } = task.input;

        const state = await rt.snapshot(IssueState, rt.conversationId, context);
        const { branch, openPr } = await chooseBranch(rt, context, repo, issue, state?.branch);
        const defaultBranch = state?.settings?.defaultBranch ?? (await github.defaultBranch(repo));

        const worktree = await worktrees.prepare(repo, issue, { branch, openPr, defaultBranch });
        await reviews.undoReview(rt, context, task.input, worktree);

        const settings = state?.settings ?? (await loadSettings(rt, context, repo, defaultBranch));

        if (settings.setup && (worktree.created || state?.setupRan !== settings.setup)) {
          const result = await runCommand(rt, context, settings.setup, worktree.path);
          if (!result.ok) throw new PipelineFailure(`setup failed: ${settings.setup}`, result.output);
        }

        await go(
          rt,
          context,
          { phase: "implement" },
          {
            setupRan: settings.setup,
            worktreePath: worktree.path,
            branch: worktree.branch,
            startHead: state?.pushedHead ?? null,
            budgetFrom: { at: Date.now(), costUsd: await spentCostUsd(rt, context) },
          },
        );
      }),

      implement: step("implement", async (task, rt, context) => {
        const { repo, issue, requestId, instructions, trigger } = task.input;

        if (trigger === "web" || trigger === "pr") await converse(rt, context, task.input);
        else {
          const [data, comments] = await Promise.all([
            github.getIssue(repo, issue),
            github.listIssueComments(repo, issue),
          ]);

          const attachments = await place(rt, context, task.input, [
            { folder: "issue", texts: [data.body] },
            ...comments.map(({ id, body }) => ({ folder: `issue-comment-${id}`, texts: [body] })),
          ]);

          await converse(rt, context, task.input, {
            content: implementPrompt(deps.config.owner, repo, data, comments, instructions, attachments),
            requestId: `${requestId}:implement`,
            ...(attachments.length > 0 && {
              entry: { kind: PROMPT_ENTRY, data: { files: attachedFiles(attachments) } },
            }),
          });
        }

        await go(rt, context, { phase: "verify", attempt: 0 }, { costUsd: await shownCostUsd(rt, context) });
      }),

      verify: step("verify", async (task, rt, context) => {
        const { repo, issue } = task.input;
        const { attempt } = task.state.checkpoint;

        const state = await rt.snapshot(IssueState, rt.conversationId, context);
        const { checks } = settingsOf(state);
        const { startHead, branch = "" } = state ?? {};

        const unchanged =
          startHead != null &&
          !(await worktrees.uncommitted(repo, issue)) &&
          (await worktrees.headSha(repo, issue, branch)) === startHead;

        // A round without commits, such as one that only answers review comments, has nothing new to check.
        const failure = unchanged ? undefined : await firstFailure(worktrees, rt, context, task.input, checks);

        if (!failure) {
          if (await hasPendingNotes(rt, context)) return go(rt, context, { phase: "revise" });

          const reviewed = await reviews.needsReview(rt, context, task.input);

          return go(rt, context, { phase: reviewed ? "agent-review" : "publish" });
        }

        if (attempt >= deps.config.maxFixAttempts)
          throw new PipelineFailure(`${failure.problem} after ${attempt} fix attempt(s)`, failure.output);

        await go(
          rt,
          context,
          { phase: "fix", attempt: attempt + 1, output: tail(failure.output, MAX_CHECKPOINT_OUTPUT_CHARS) },
          { attempts: attempt + 1 },
        );
      }),

      fix: step("fix", async (task, rt, context) => {
        const { attempt, output } = task.state.checkpoint;

        const revisions = (await rt.snapshot(IssueState, rt.conversationId, context))?.revisions ?? 0;

        await converse(rt, context, task.input, {
          content: fixPrompt(attempt, deps.config.maxFixAttempts, output),
          requestId: `${task.input.requestId}:fix-${revisions ? `${revisions}-` : ""}${attempt}`,
        });

        await go(rt, context, { phase: "verify", attempt }, { costUsd: await shownCostUsd(rt, context) });
      }),

      "agent-review": step("agent-review", async (task, rt, context) => {
        await reviews.review(rt, context, task.input);
      }),

      revise: step("revise", async (task, rt, context) => {
        // `report` may already have posted the PR link before a late note sent the run back here.
        await upsertStatus(deps, await statusTarget(rt, context, task.input), WORKING_STATUS);

        const reviewId = task.state.checkpoint.review;
        const review = (await reviewsOf(rt, context)).find(({ id }) => id === reviewId);

        await converse(
          rt,
          context,
          task.input,
          review && { content: findingsPrompt(review), requestId: `agent-review:${review.id}` },
        );

        const revisions = (await rt.snapshot(IssueState, rt.conversationId, context))?.revisions ?? 0;

        await go(
          rt,
          context,
          { phase: "verify", attempt: 0 },
          { costUsd: await shownCostUsd(rt, context), revisions: revisions + 1 },
        );
      }),

      publish: step("publish", async (task, rt, context) => {
        const { repo, issue } = task.input;

        const state = await rt.snapshot(IssueState, rt.conversationId, context);
        const settings = settingsOf(state);
        const head = state?.branch ?? "";
        const { restoreTo } = task.state.checkpoint;

        if (restoreTo) await worktrees.restore(repo, issue, head, restoreTo);

        if ((await worktrees.commitsAhead(repo, issue, head, settings.defaultBranch)) === 0) {
          const explanation = lastAssistantText((await rt.context(rt.conversationId, context)).messages);

          throw new PipelineFailure("no changes: the agent produced no commits", explanation);
        }

        await worktrees.push(repo, head, settings.defaultBranch);

        let pr = await github.findOpenPr(repo, head);

        if (!pr) {
          const content = await prContent(rt, context, task.input, state, settings);
          pr = await github.createPr(repo, { head, base: settings.defaultBranch, ...content });
        } else if (state?.prTitle || state?.prBody) {
          await github.updatePr(repo, pr.number, await prContent(rt, context, task.input, state, settings));
        }

        await go(
          rt,
          context,
          { phase: "report", prUrl: pr.url },
          {
            prUrl: pr.url,
            // A merge the webhook recorded after `findOpenPr` is final, since a merged PR can't reopen.
            ...((state?.prNumber !== pr.number || state.prState !== "merged") && { prState: "open" }),
            prNumber: pr.number,
            pushedHead: await worktrees.headSha(repo, issue, head),
          },
        );
      }),

      report: step("report", async (task, rt, context) => {
        const { repo, issue } = task.input;
        const { prUrl } = task.state.checkpoint;

        if (await hasPendingNotes(rt, context)) return go(rt, context, { phase: "revise" });

        const state = await rt.snapshot(IssueState, rt.conversationId, context);
        const pr = state?.prNumber;

        if (pr != null) {
          await postReplies(rt, context, repo, pr);

          if (state?.reviewer)
            await github
              .requestReview(repo, pr, state.reviewer)
              .catch((error) => log("could not request the review", { error: messageOf(error) }));
        }

        const costUsd = await shownCostUsd(rt, context);
        const review = (await reviewsOf(rt, context)).findLast(({ requestId }) => requestId === task.input.requestId);

        const unchanged =
          state?.startHead != null && (await worktrees.headSha(repo, issue, state.branch)) === state.startHead;

        const answers = await answersOf(rt, context, task.input, state, unchanged);
        const noChanges = answers.text && !answers.inline ? ANSWERED_STATUS : NO_CHANGES_STATUS;

        let headline = `Pull request: ${prUrl}`;
        if (state?.statusOn) headline = unchanged ? noChanges : PUSHED_STATUS;

        await upsertStatus(
          deps,
          { repo, issue, statusOn: state?.statusOn },
          [
            headline,
            answers.text,
            review && reviewLine(review, reviewUrl(deps.publicUrl, repo, issue)),
            `Cost: $${costUsd.toFixed(4)}`,
          ]
            .filter(Boolean)
            .join("\n\n"),
        );

        await advance(
          rt,
          context,
          { status: "terminal", outcome: { status: "completed", result: { prUrl } } },
          { phase: "done", costUsd, reviewer: null },
          true,
        );
      }),

      failed: async (task, rt, context) => {
        const { reason, output } = task.state.checkpoint;

        await reviews.closeReview(rt, context, "failed", reason);
        await upsertStatus(deps, await statusTarget(rt, context, task.input), failureComment(reason, output));

        await advance(
          rt,
          context,
          { status: "terminal", outcome: { status: "failed", error: { message: reason } } },
          { phase: "failed", lastError: reason, costUsd: await shownCostUsd(rt, context) },
        );
      },
    },

    abort: async (task, rt, context) => {
      await (await rt.conversation(rt.conversationId, context))?.abort(context);
      await reviews.closeReview(rt, context, "aborted", "the run was stopped");
      await requeueWithdrawnNotes(rt, context);

      await upsertStatus(
        deps,
        await statusTarget(rt, context, task.input),
        "Stopped. The worktree is kept; comment `/mike` to continue.",
      ).catch((error) => log("could not update the status comment", { error: messageOf(error) }));

      await advance(
        rt,
        context,
        { status: "terminal", outcome: { status: "aborted", reason: "/mike stop" } },
        { phase: "aborted", costUsd: await shownCostUsd(rt, context) },
      );
    },
  });
}

export type IssuePipeline = ReturnType<typeof createIssuePipeline>;
