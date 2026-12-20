import type { Context } from "@earendil-works/chord/context";
import type { Worktrees } from "../../contracts.ts";
import { tail } from "../../text.ts";
import { uncommittedOutput } from "./prompts.ts";
import { envOf } from "./runState.ts";
import type { Rt } from "./types.ts";

const COMMAND_TIMEOUT_SECONDS = 900;
const MAX_OUTPUT_CHARS = 20_000;

/** Runs `command` in the runner, keeping the tail of its output. */
export const runCommand = async (rt: Rt, context: Context, command: string, cwd: string) => {
  const env = await envOf(rt, context);

  let output = "";

  const result = await env.exec(
    command,
    {
      cwd,
      timeout: COMMAND_TIMEOUT_SECONDS,
      onOutput: (text) => {
        output = tail(output + text, MAX_OUTPUT_CHARS);
      },
    },
    context,
  );

  if (!result.ok) return { ok: false, output: `${output}\n[${result.error.message}]` };

  return { ok: result.value.exitCode === 0, output };
};

/** Checks run only on a clean tree, so they verify exactly the commits that get pushed. */
export const firstFailure = async (
  worktrees: Worktrees,
  rt: Rt,
  context: Context,
  { repo, issue }: { repo: string; issue: number },
  checks: readonly string[],
) => {
  const uncommitted = await worktrees.uncommitted(repo, issue);
  if (uncommitted) return { problem: "uncommitted changes remain", output: uncommittedOutput(uncommitted) };

  for (const command of checks) {
    const result = await runCommand(rt, context, command, worktrees.worktreePath(repo, issue));
    if (!result.ok) return { problem: `\`${command}\` still fails`, output: `$ ${command}\n${result.output}` };
  }

  return undefined;
};
