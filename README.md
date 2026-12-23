# mike-factory

A self-hosted coding agent that turns a GitHub issue into a pull request. Comment `/mike` on an issue and it reads the issue, implements the change, runs the repo's checks, and opens a PR.

## Usage

- `/mike` starts a run on the issue and requests your review on its PR; `/mike <text>` adds instructions.
- `/mike` on an issue with an open agent PR continues on that PR. Once that PR is closed, it opens a new one.
- `/mike --review <text>` on an issue with an open agent PR, or on that PR, also has the change reviewed by a second agent.
- `/mike stop` aborts the run.
- On mike's PR, request changes or comment `/mike <text>` (including inline) to have it revise the PR. It replies in the threads and re-requests your review.

Files you attach to the issue, its comments, your PR feedback or a status page message (screenshots, logs, PDFs, archives) are saved next to the agent's worktree, never in the PR, and the agent opens them with its own tools. Up to five files of 10 MiB each per message; the agent is told about any that are skipped. The status page shows each file with the message it came with, to open or download.

Progress appears in a single status comment on the issue, or on the PR for runs started there. If the agent can't proceed and makes no commits, that comment includes its explanation. Ask a question, such as `/mike why this approach?`, and the answer appears there or in the review thread you asked in. A status page, behind GitHub sign-in for the allowlisted users, lists all runs live, shows each agent's conversation, and lets you steer a running agent or continue a finished one.

Install the status page from your browser's install menu, or Safari's **Share → Add to Home Screen**, on supported devices. The installed app still needs a connection and GitHub sign-in; it doesn't save runs for offline use.

## How it works

- A GitHub App webhook starts a durable run per issue: prepare, implement, verify, agent review, publish, report.
- The agent edits and commits locally; the pipeline runs the repo's checks and pushes only verified commits.
- Before a PR opens, a second agent reviews the change in its own session. The first agent fixes each finding or declines it with a reason; the run page's **Agent review** tab shows them all.
- Run state lives in SQLite, so a restart resumes where it left off and still opens exactly one PR.
- Each repo sets its setup command and checks in a `.mike.yaml`; the factory sets the model and budgets.
- The repo's root `AGENTS.md` (else `CLAUDE.md`, else `README.md`) is part of the agent's system prompt.
- Skills in `.agents/skills/` are offered to the agent and loaded on demand.

## Docs

- [Setup](docs/setup.md): local development, configuration, GitHub App and deployment.
