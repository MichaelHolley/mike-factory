import type { Context } from "@earendil-works/chord/context";
import type { AgentChange, PhaseHandler, RunningTask, TaskRuntime } from "@earendil-works/pi-durable";
import type { FactoryConfig } from "../../config.ts";
import type { GitHubClient, Worktrees } from "../../contracts.ts";
import type { BranchNamer } from "../branchNamer.ts";

export type PipelineInput = {
  repo: string;
  issue: number;
  requestId: string;
  instructions: string;
  /** `web` or `pr`: started by a run-page message or PR feedback, so `implement` sends only the pending notes. */
  trigger?: "comment" | "web" | "pr";
};

export type PipelineState =
  | { phase: "queued" }
  | { phase: "prepare" }
  | { phase: "implement" }
  | { phase: "verify"; attempt: number }
  | { phase: "fix"; attempt: number; output: string }
  | { phase: "agent-review" }
  /** `review`: the agent review whose findings the agent gets. */
  | { phase: "revise"; review?: number }
  /** `restoreTo`: the reviewed commit to publish instead of the branch's current one. */
  | { phase: "publish"; restoreTo?: string }
  | { phase: "report"; prUrl: string }
  | { phase: "failed"; reason: string; output: string | null };

export type PipelineResult = { prUrl: string | null };

export interface PipelineDeps {
  config: FactoryConfig;
  github: GitHubClient;
  worktrees: Worktrees;
  log?: (msg: string, data?: object) => void;
  /** Pipelines that may run at once across all repos; the rest wait in `queued`. */
  maxConcurrent?: number;
  /** Base URL of the status page; status comments and PR bodies link to the run when set. */
  publicUrl?: string;
  /** Phase at whose start the process exits once per pipeline task, to test restart safety. */
  crashAt?: string;
  /** What a reviewer's conversation changes about the agent it copies from the issue conversation. */
  reviewer: AgentChange;
  nameBranch?: BranchNamer;
}

export type Run = Pick<PipelineInput, "repo" | "issue">;
export type Rt = TaskRuntime<PipelineInput, PipelineState, PipelineResult, object>;
export type PhaseName = PipelineState["phase"];

export type Running<P extends PhaseName> = RunningTask<
  PipelineInput,
  Extract<PipelineState, { phase: P }>,
  PipelineResult
>;

export type Handler<P extends PhaseName> = PhaseHandler<
  PipelineInput,
  Extract<PipelineState, { phase: P }>,
  PipelineState,
  PipelineResult,
  object
>;

export type Log = (msg: string, data?: object) => void;

/** Exits the process the first time the pipeline reaches `point`, when `crashAt` names it. */
export type CrashOnce = (point: string, rt: Rt, context: Context) => Promise<void>;

/** Fails the run with `output` shown in the status comment; other errors fail it with their message only. */
export class PipelineFailure extends Error {
  constructor(
    message: string,
    readonly output: string | null = null,
  ) {
    super(message);
  }
}
