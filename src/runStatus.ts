import type { RunFailureReason } from "@earendil-works/pi-durable";

/** A phase the pipeline stores. */
export type PipelinePhase =
  | "queued"
  | "prepare"
  | "implement"
  | "verify"
  | "fix"
  | "agent-review"
  | "revise"
  | "publish"
  | "report"
  | "done"
  | "failed"
  | "aborted";

export type PrState = "open" | "merged" | "closed";

/** A run's public phase: a finished run with a PR is in review until the PR merges or closes. */
export type IssuePhase = Exclude<PipelinePhase, "done"> | "review" | "merged" | "closed";

/** A PR review the owner sent, as the run page shows it. */
export type ReviewCard = {
  reviewer: string;
  state: string;
  url: string;
  comments: { path: string; line: number | null; body: string; url: string }[];
};

export type ReviewFinding = {
  /** `<review>.<finding>`, e.g. `2.1`. */
  id: string;
  severity: "major" | "minor";
  title: string;
  body: string;
  path: string | null;
  line: number | null;
  /** What the implementing agent did about it; null until it answers. */
  resolution: { outcome: "fixed" | "declined"; note: string } | null;
};

/** One review of the run's changes by a separate agent, as the run page shows it. */
export type AgentReview = {
  id: number;
  status: "running" | "done" | "failed" | "aborted";
  /** Commit the review looked at. */
  headSha: string;
  model: string;
  summary: string | null;
  findings: ReviewFinding[];
  /** Why there is no review or, on a `done` one, why the answers to its findings were dropped. */
  error: string | null;
  costUsd: number;
  startedAt: string;
  finishedAt: string | null;
};

export type FindingOutcome = "fixed" | "declined" | "unanswered";

/** A run's agent reviews in numbers, for the metrics page. */
export type ReviewTally = {
  /** Reviews that finished with a verdict. */
  done: number;
  /** What every review cost, finished or not. */
  costUsd: number;
  /** Findings of the finished reviews. */
  findings: { severity: ReviewFinding["severity"]; outcome: FindingOutcome }[];
};

export function tallyReviews(reviews: readonly AgentReview[]): ReviewTally {
  const done = reviews.filter((review) => review.status === "done");

  return {
    done: done.length,
    costUsd: reviews.reduce((sum, review) => sum + review.costUsd, 0),
    findings: done.flatMap((review) =>
      review.findings.map(({ severity, resolution }) => ({ severity, outcome: resolution?.outcome ?? "unanswered" })),
    ),
  };
}

/** A file attached to a message: stored at `path`, `<folder>/<name>` under the issue's attachments, or skipped. */
export type AttachedFile = { name: string; source: string } & ({ path: string } | { skipped: string });
export type StoredFile = Extract<AttachedFile, { path: string }>;

export type TranscriptItem =
  | { kind: "user"; text: string; files?: AttachedFile[] }
  /** `streaming`: still being written. `interrupted`: cut off before it was finished. */
  | { kind: "assistant"; text: string; streaming?: true; interrupted?: true }
  | { kind: "human"; text: string; pending?: true; review?: ReviewCard; files?: AttachedFile[] }
  | {
      kind: "tool";
      name: string;
      summary: string;
      args: string;
      result?: { text: string; isError: boolean };
      /** What the call printed so far, empty before its first output; set only while it runs. */
      output?: string;
    }
  /** The agent is working; `retry` is the error it waits out before trying again. */
  | { kind: "busy"; retry?: string }
  /** Why the agent's last run ended without an answer. */
  | { kind: "failure"; reason: RunFailureReason; detail?: string };

export type RunStatus = {
  repo: string;
  issue: number;
  issueUrl: string;
  title: string | null;
  branch: string;
  phase: IssuePhase;
  attempts: number;
  costUsd: number;
  model: string | null;
  thinkingLevel: string | null;
  prUrl: string | null;
  /** Null when unknown, for runs published before PR states were stored. */
  prState: PrState | null;
  lastError: string | null;
  agentReviews: ReviewTally;
  startedAt: string | null;
  updatedAt: string | null;
};
