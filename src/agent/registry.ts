import { createRegistry, defineExtension, type AgentChange, type TaskId } from "@earendil-works/pi-durable";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import type { AgentDeps } from "./harness.ts";
import { RespondToFinding, SubmitReview } from "./extensions/agent-review.ts";
import { createGithubTools } from "./extensions/github.ts";
import { createGuards } from "./extensions/guards.ts";
import { checkedImages } from "./images.ts";
import { createPullRequestTools } from "./extensions/pull-request.ts";
import { createReviewTools } from "./extensions/review.ts";
import { createRepoContext } from "./extensions/repo-context.ts";
import { createSkills } from "./extensions/skills.ts";
import { REVIEWER_INSTRUCTIONS } from "./tasks/agentReview.ts";
import { createIssuePipeline } from "./tasks/issuePipeline.ts";

const REVIEWER_TOOLS = new Set(["read", "bash", "get_issue", "list_issue_comments", "load_skill", "submit_review"]);

/** `defaultExtensions` are what a conversation gets unless it selects others: all installed ones but the reviewer's. */
export function createAgentRegistry(deps: AgentDeps, opts: { crashAt?: string; abortTask: (id: TaskId) => void }) {
  const agentExtensions = [
    createCodingTools({ images: checkedImages() }),
    createRepoContext(deps.config.owner, deps.ownerPreferences),
    createSkills(deps.skills ?? []),
    createGithubTools(deps.github),
    createPullRequestTools(deps.publicUrl),
    createReviewTools(deps.github),
    RespondToFinding,
    createGuards({
      config: deps.config,
      abortTask: opts.abortTask,
      attachmentsPath: deps.worktrees.attachmentsPath,
    }),
  ];

  const reviewer: AgentChange = {
    extensions: { add: [SubmitReview] },
    tools: [...agentExtensions, SubmitReview]
      .flatMap(({ tools = [] }) => tools)
      .filter(({ name }) => REVIEWER_TOOLS.has(name)),
    instructions: REVIEWER_INSTRUCTIONS,
  };

  const pipeline = createIssuePipeline({ ...deps, reviewer, crashAt: opts.crashAt });
  const defaultExtensions = [...agentExtensions, defineExtension({ name: "issue-pipeline", tasks: [pipeline] })];

  const registry = createRegistry();
  for (const extension of [...defaultExtensions, SubmitReview]) registry.install(extension);

  return { registry, pipeline, defaultExtensions };
}
