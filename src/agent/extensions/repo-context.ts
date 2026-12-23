import { defineExtension, section } from "@earendil-works/pi-durable";
import { runOf } from "../docs.ts";

export const MAX_DOC_CHARS = 20_000;
const CONTEXT_FILES = ["AGENTS.md", "CLAUDE.md", "README.md"];
const NESTED_HINT = "Subdirectories may have their own AGENTS.md; read it before changing files there.";

export function createRepoContext(owner: string) {
  return defineExtension({
    name: "repo-context",
    sections: [
      section("repository", async (input, context) => {
        const { state, isReviewer } = await runOf(input.read, input.conversationId, context);
        const settings = state?.settings;
        if (!state || !settings) return undefined;

        return [
          `Repository: ${owner}/${state.repo} (default branch ${settings.defaultBranch}), working on issue #${state.issue} on branch ${state.branch}.`,
          !isReviewer &&
            `To catch up with the default branch, merge \`origin/${settings.defaultBranch}\`, fetched when this round started; the local \`${settings.defaultBranch}\` branch is stale. Don't rebase: published commits can't be rewritten.`,
          `Install: ${settings.setup ?? "none"}`,
          `Checks: ${settings.checks.join(" && ") || "none"}`,
          !isReviewer &&
            settings.checks.length > 0 &&
            "Run the checks before you finish, or the ones that cover your change when the full set is slow. The pipeline runs them again on your committed work and sends you any failure output.",
        ]
          .filter(Boolean)
          .join("\n");
      }),
      section("project-instructions", async (input, context) => {
        const { state } = await runOf(input.read, input.conversationId, context);
        const env = input.env;
        if (!state || !env) return undefined;

        return projectInstructions(async (name) => {
          const file = await env.readTextFile(`${state.worktreePath}/${name}`, context);

          return file.ok ? file.value : undefined;
        });
      }),
    ],
  });
}

export async function projectInstructions(read: (name: string) => Promise<string | undefined>) {
  for (const name of CONTEXT_FILES) {
    const content = await read(name);
    if (content === undefined) continue;

    if (content.length <= MAX_DOC_CHARS) {
      return `${NESTED_HINT}\n\n${name} (already included in full; don't read it again, even on follow-up rounds):\n${content}`;
    }

    return `${NESTED_HINT}\n\n${name} (already included up to the truncation point; don't read that part again, even on follow-up rounds):\n${content.slice(0, MAX_DOC_CHARS)}\n[Truncated at ${MAX_DOC_CHARS} characters; read ${name} for the rest.]`;
  }

  return NESTED_HINT;
}
