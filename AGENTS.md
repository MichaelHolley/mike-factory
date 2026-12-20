# AGENTS.md

Self-hosted agent that turns a `/mike` comment on a GitHub issue into a pull request. Overview in `README.md`, setup and config in `docs/setup.md`.

- Use pnpm. Verify with `pnpm lint`, `pnpm typecheck` and `pnpm test`; run `pnpm format` before committing.
- Running the server needs GitHub App secrets even with `MODEL=faux`; use the tests to verify behavior offline.
- For UI work without secrets, run `pnpm dev:mock` (the real HTTP server on :3000 with in-memory sample runs and no GitHub, `src/dev/mock.ts`) alongside `pnpm -C web dev`.

## Code map

- `src/contracts.ts`: interfaces between the HTTP server, GitHub, git and the agent.
- `src/agent/tasks/issuePipeline.ts`: the run's phases. Its helpers sit beside it in `src/agent/tasks/`: `prompts.ts`, `conversation.ts` (notes and waiting on the agent), `reviewSteps.ts` (agent review lifecycle), `publish.ts`, `checks.ts`, `status.ts`.
- `src/agent/service.ts`: starts, stops and lists runs.
- `src/agent/extensions/`: agent tools, system prompt sections, and the guards that block commands and enforce budgets.
- `src/git/worktrees.ts`: the server's trusted mirrors, the agent's bare clones and per-issue worktrees, and publishing.
- `src/runner.ts`: where agent tools run, the runner container over SSH or, without `RUNNER_HOST`, the server process.

## Rules

- Every pipeline phase must be safe to rerun from its top after a crash; `test/agent/crash.test.ts` checks this.
- When a change alters run state or behavior, consider migrating existing runs if it's a low-effort quick win that leaves every existing feature working.
- Secrets never reach `process.env` or tool shells; see `src/secrets.ts`.
- Agent tools and every command on the agent's repos run in the runner through the execution environment. Server-side code never runs commands inside directories the runner can write.
- Server-side git commands that take input from the runner (bundles) fetch one fully qualified ref with `--no-tags` and fsck, and the image's git must be 2.46 or newer.
- Only pipeline code pushes, opens PRs or comments on GitHub. The agent only edits and commits locally.
- No nested ternaries. oxlint's `no-nested-ternary` doesn't reach Vue templates, so avoid them there too.
- Keep code scannable: separate logical steps inside a function, and groups of declarations, with empty lines. Empty lines are the current way to break up dense code. Concretely, in `.ts` files and Vue `<script>` blocks:
  - Put an empty line between a guard (an early `if (...) return`/`throw`, with or without braces) and the code after it, and between consecutive guards that check different things.
  - Put an empty line before the final `return`, unless the function body is only that return or a short declaration-then-return pair.
  - Group related `const` declarations together; separate them from the next group (inputs and parsing, lookups, decisions, side effects, result) with an empty line.
  - Surround every multi-line statement (`if`/`for`/`try` blocks, multi-line calls, object literals) with empty lines, except at the start of a block.
  - Aim for no more than about 4 consecutive lines without a break. Never add empty lines inside an object literal, argument list or a single chained expression.
- Build interactive controls from `@ui-sdk/vue` components, themed through the `--ui-*` tokens in `web/src/style.css`. Use the `ui-sdk` skill if it's installed. Its docs for the installed version are in `web/node_modules/@ui-sdk/vue/docs/`: read `llms.txt` first, then only the pages you need. Its default styles are in `web/node_modules/@ui-sdk/core/dist/web.css`.
- Style the web UI with Tailwind utilities and the theme tokens in `web/src/style.css`, not custom CSS. Avoid arbitrary values like `w-[6px]` or `max-[48rem]:`; use the nearest scale class or breakpoint, even if it isn't pixel-identical.
- Use distinctive `@lucide/vue` icons to make things recognizable at a glance, and use the same icon for a concept everywhere. For example, a run's PR always uses `GitPullRequest` (`GitMerge` once merged, `GitPullRequestClosed` once closed), and a phase always uses its icon from `stepLook` in `web/src/phase.ts`.

## Charts

- Use `@tanstack/charts` (Vue adapter: `@tanstack/charts/vue`). Don't stick to the bar, line and dot charts already in the app: the library also has heatmaps, beeswarms, regressions, ridgelines, violins, box plots, waffles, difference areas and more. Pick the type that fits the question the chart answers.
- Its docs for the installed version are in `web/node_modules/@tanstack/charts/docs/`: start with `reference/index.md`.

## Tests

- Unit tests sit next to the source as `*.test.ts`.
- Never test the web app's Vue components. Test its plain `.ts` modules only, and only when critical.
- Pipeline tests live in `test/agent/`, one file per area (core, owner notes, PR feedback, agent review, PR lifecycle). They use `support.ts` (`FakeGitHub`, faux model, local git remotes) and `setup.ts` (per-test temp dir, `launch`, `status`).
- A guard change needs a case in `test/agent/guards.test.ts`.
- Test real behavior, not mocks: a test that only checks what a mock returns, or a test for a test fake, adds nothing.
- Test each behavior once, at the cheapest level that proves it; don't repeat unit-tested cases through the HTTP or pipeline layers.
- Tests run git with the machine's global config, so a global `tag.gpgsign true` fails `src/git/worktrees.test.ts` with `fatal: no tag message?`; run them with `GIT_CONFIG_GLOBAL=/dev/null`.

## Documentation

- `README.md` is a landing page for first-time visitors: what mike-factory is, how to use it, and how it works at a glance.
- `docs/setup.md` is setup instructions: the steps and settings an operator needs to run it.
- Document what a reader needs, and leave implementation details, API shapes, UI behavior and change history to the code and git log.
- When a change affects usage, setup, config or commands, update these docs in the same change; keep each edit a line or two.

## Commit

Commit using conventional commit messages.
