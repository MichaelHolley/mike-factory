import type { Context } from "@earendil-works/chord/context";
import { IssueState } from "../docs.ts";
import { runUrl } from "../runUrl.ts";
import type { PipelineDeps, PipelineInput, Rt } from "./types.ts";

/** One comment per issue, edited in place, shows the run's state instead of labels. */
export const STATUS_MARKER = "agent-status";
export const WORKING_STATUS = "Working on this. Comment `/mike stop` to abort.";
export const NO_CHANGES_STATUS = "No code changes, see replies.";
/** For a round whose answer is in the status comment itself. */
export const ANSWERED_STATUS = "No code changes.";
export const PUSHED_STATUS = "Done. Pushed the changes.";

/**
 * Upserts the run's status comment on `statusOn`, the issue when null, ending it with the run's page link when
 * `publicUrl` is set.
 */
export const upsertStatus = (
  deps: Pick<PipelineDeps, "github" | "publicUrl">,
  run: { repo: string; issue: number; statusOn?: number | null },
  body: string,
) => {
  const link = runUrl(deps.publicUrl, run.repo, run.issue);

  return deps.github.upsertComment(
    run.repo,
    run.statusOn ?? run.issue,
    STATUS_MARKER,
    link ? `${body}\n\n${link}` : body,
  );
};

/** Where the run's status comment goes: the issue, or the PR whose feedback started the run. */
export const statusTarget = async (rt: Rt, context: Context, input: PipelineInput) => ({
  repo: input.repo,
  issue: input.issue,
  statusOn: (await rt.snapshot(IssueState, rt.conversationId, context))?.statusOn,
});
