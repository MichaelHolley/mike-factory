import type { Context } from "@earendil-works/chord/context";
import { defineDoc, defineDocFamily, type ConversationId, type DocumentReader } from "@earendil-works/pi-durable";
import type { RepoSettings } from "../config.ts";
import type { ReviewFeedback } from "../contracts.ts";
import type { AgentReview, PipelinePhase, PrState, StoredFile } from "../runStatus.ts";
import type { RunStart } from "./extensions/guards.ts";

export type { PipelinePhase };

/** What a run uses of its repo, read once at `prepare`, so a crash rerun or a later default-branch change can't mix settings. */
export type RunSettings = RepoSettings & { defaultBranch: string };

export type IssueIndexValue = { conversationId: number | null };

export const IssueIndex = defineDocFamily<IssueIndexValue, null>({
  kind: "app.issueIndex",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({ conversationId: null }),
  checkpointWhen: () => false,
});

export type IssueStateValue = {
  repo: string;
  issue: number;
  title?: string | null;
  branch: string;
  worktreePath: string;
  phase: PipelinePhase;
  attempts: number;
  prUrl: string | null;
  prState?: PrState | null;
  /** Legacy: read for runs stored before `prState`, never written. */
  prMerged?: boolean;
  costUsd: number;
  lastError: string | null;
  pipelineTaskId: number | null;
  requestId: string | null;
  /** Null until the run's `prepare` has read them. */
  settings?: RunSettings | null;
  /** The setup command that last succeeded in the worktree, so a changed one runs again. */
  setupRan?: string | null;
  /** `revise` rounds of the current run; keeps fix request IDs unique once a revision restarts the attempts. */
  revisions?: number;
  prTitle?: string | null;
  prBody?: string | null;
  startedAt?: string | null;
  updatedAt?: string | null;
  /** Issue or PR number that carries the run's status comment; null means the issue. */
  statusOn?: number | null;
  prNumber?: number | null;
  /** Login whose review the run requests when it finishes; set by the `/mike` comment or PR feedback that started it. */
  reviewer?: string | null;
  /** Branch head `publish` last pushed. */
  pushedHead?: string | null;
  /** `pushedHead` when the run started, so a head equal to it means the run has nothing new to verify or push. */
  startHead?: string | null;
  /** Conversation spend when the run started, so budgets count per run. */
  budgetFrom?: RunStart | null;
  /** The owner asked for an agent review with `--review`; cleared when that review starts. */
  reviewRequested?: boolean;
};

export const IssueState = defineDoc<IssueStateValue>({
  kind: "app.issueState",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({
    repo: "",
    issue: 0,
    title: null,
    branch: "",
    worktreePath: "",
    phase: "prepare",
    attempts: 0,
    prUrl: null,
    prState: null,
    costUsd: 0,
    lastError: null,
    pipelineTaskId: null,
    requestId: null,
    settings: null,
    setupRan: null,
    prTitle: null,
    prBody: null,
    startedAt: null,
    updatedAt: null,
    statusOn: null,
    prNumber: null,
    reviewer: null,
    pushedHead: null,
    startHead: null,
    budgetFrom: null,
  }),
  checkpointWhen: () => false,
});

export const asConversationId = (id: number) => id as ConversationId;

/**
 * A message from the owner on the run page or PR; `id` is the client's UUID or the webhook action's id, so a retry adds
 * nothing. `tries` counts deliveries withdrawn by a stop, so the next delivery submits under a fresh request ID. A
 * review note carries the review, and its `text` holds the `/mike` instructions. `files` are the run-page uploads, already
 * stored in the note's attachments folder.
 */
export type Note = {
  id: string;
  text: string;
  at: string;
  deliveredAt: string | null;
  tries?: number;
  review?: ReviewFeedback;
  files?: StoredFile[];
};

/** Stands in for the text of a bare `--review`, which asks for no changes. */
export const REVIEW_ONLY = "Have the change reviewed as it is. Make no changes before the review.";

/** Kept apart from `IssueState` so the pipeline's patches and the server's note writes never clobber each other. */
export const IssueNotes = defineDoc<{ items: Note[] }>({
  kind: "app.issueNotes",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ items: [] }),
  checkpointWhen: () => false,
});

/** The agent's draft replies to review comments, which `report` posts after pushing. `postedAt` also settles a `skipped` one. */
export type ReviewReply = { commentId: number; body: string; postedAt: string | null; skipped?: boolean };

export const ReviewReplies = defineDoc<{ items: ReviewReply[] }>({
  kind: "app.reviewReplies",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ items: [] }),
  checkpointWhen: () => false,
});

/** `conversationId` is the reviewer's own conversation. */
export type AgentReviewItem = AgentReview & {
  /** The run's `requestId`, since each run is reviewed once. */
  requestId: string;
  conversationId: number;
  /** The worktree may hold the reviewer's changes until it is reset to `headSha`. */
  needsRestore: boolean;
  /** The PR title and body as of `headSha`, to publish that commit when answering the findings fails. */
  draft: Pick<IssueStateValue, "prTitle" | "prBody">;
};

/** On the issue conversation: every agent review of the issue's changes, oldest first. */
export const AgentReviews = defineDoc<{ items: AgentReviewItem[] }>({
  kind: "app.agentReviews",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ items: [] }),
  checkpointWhen: () => false,
});

/** On a reviewer's conversation: the issue conversation it works for. */
export const ReviewScope = defineDoc<{ parent: number | null }>({
  kind: "app.reviewScope",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ parent: null }),
  checkpointWhen: () => false,
});

/** The run `conversationId` works for. A reviewer has no `IssueState` of its own, or it would be listed as a run. */
export async function runOf(read: Pick<DocumentReader, "snapshot">, conversationId: ConversationId, context: Context) {
  const parent = (await read.snapshot(ReviewScope, conversationId, context))?.parent ?? null;
  const issueConversation = parent === null ? conversationId : asConversationId(parent);

  return {
    isReviewer: parent !== null,
    issueConversation,
    state: await read.snapshot(IssueState, issueConversation, context),
  };
}

/** Entry kind of the message that the answers to a review's findings were dropped. */
export const DROPPED_ENTRY = "app.reviewDropped";

/** Entry kind of a delivered note; its data is `{ id, text, review?, files? }` and its model message is the note prompt. */
export const HUMAN_ENTRY = "app.human";

/** Entry kind of the implement prompt; its data is `{ files }`, the `AttachedFile`s it lists. */
export const PROMPT_ENTRY = "app.prompt";
