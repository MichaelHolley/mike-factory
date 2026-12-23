import type { Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { Harness, type Storage } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { FactoryConfig } from "../config.ts";
import type { GitHubClient, IssueService, Worktrees } from "../contracts.ts";
import type { BranchNamer } from "./branchNamer.ts";
import type { Skill } from "./extensions/skills.ts";
import { capReads } from "./images.ts";
import { createAgentRegistry } from "./registry.ts";
import { createIssueService } from "./service.ts";

export interface AgentDeps {
  config: FactoryConfig;
  github: GitHubClient;
  worktrees: Worktrees;
  /** Where the agent's tools run for a conversation whose agent works in `cwd`. */
  env: (cwd: string) => ExecutionEnv;
  log?: (msg: string, data?: object) => void;
  maxConcurrent?: number;
  publicUrl?: string;
  skills?: readonly Skill[];
  /** Markdown that every agent gets in its system prompt, in every repo. */
  ownerPreferences?: string;
  /** Names a new conversation's branch; defaults to a slug of the issue title. */
  nameBranch?: BranchNamer;
}

/** Opens the harness over `storage`, installs the agent, and resumes unfinished work before returning. */
export async function openAgentHarness(
  opts: { storage: Storage; models: Models; deps: AgentDeps; crashAt?: string },
  context: Context,
): Promise<{ harness: Harness; service: IssueService }> {
  const log = opts.deps.log ?? (() => {});
  const holder: { harness?: Harness } = {};

  const { registry, pipeline, defaultExtensions } = createAgentRegistry(opts.deps, {
    crashAt: opts.crashAt,
    abortTask: (id) => {
      holder.harness?.abortTask(id, context).catch((error) => log("abortTask failed", { error: String(error) }));
    },
  });
  const harness = await Harness.open(
    opts.storage,
    {
      models: opts.models,
      registry,
      settings: { extensions: defaultExtensions },
      env: ({ cwd }) => (cwd === undefined ? undefined : capReads(opts.deps.env(cwd))),
      onReport: ({ error, ...info }) =>
        log("harness report", {
          ...info,
          error: error instanceof Error ? (error.stack ?? error.message) : String(error),
        }),
    },
    context,
  );
  holder.harness = harness;

  const service = createIssueService({ harness, storage: opts.storage, pipeline, deps: opts.deps, context });

  harness.resume();

  return { harness, service };
}
