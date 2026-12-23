# Setup

## Local development

```sh
pnpm install
cp .env.example .env   # fill in the GitHub App values
MODEL=faux DATA_DIR=./data pnpm dev
```

`MODEL=faux` uses a scripted model so nothing real runs; without it, set `OPENROUTER_API_KEY`.

For the status UI, run `pnpm -C web dev` next to the server and open http://localhost:5173. To sign in locally, set `PUBLIC_URL=http://localhost:5173` and add `http://localhost:5173/auth/callback` as a second callback URL on the App. Without GitHub App secrets, run `pnpm dev:mock` instead of `pnpm dev` to serve sample runs.

## Configuration

The factory is configured with environment variables, documented in `.env.example`. `OWNER` (the account the App is installed on), `ALLOWED_SENDER_IDS` (comma-separated GitHub user ids allowed to trigger runs and sign in to the status page) and `PUBLIC_URL` are required. `MODEL` (any OpenRouter model, default `openai/gpt-6.1-sol`), `THINKING_LEVEL`, `MAX_TURNS`, `MAX_COST_USD` and `MAX_FIX_ATTEMPTS` apply to every repo.

A second agent reviews each change before its PR opens. `REVIEW_MODEL` (default `anthropic/claude-haiku-5.5`) and `REVIEW_THINKING_LEVEL` (default `high`) set its model, and `MAX_REVIEW_COST_USD` (default 1) its budget per review, on top of `MAX_COST_USD`. A review that fails or runs out of budget doesn't stop the PR. Answering its findings counts towards the run's own budgets; when that fails, the reviewed commit is published without the answers.

Each target repo sets its own install command and ordered checks in a `.mike.yaml` at its root, read from the default branch on every run:

```yaml
setup: pnpm install --frozen-lockfile
checks:
  - pnpm lint
  - pnpm test
```

Without the file, runs have no setup and no checks, and the PR says so.

Branches are named `mike/<issue>-<slug>`, with the slug written from the issue by `BRANCH_MODEL` (default `openai/gpt-6-luna`, any model in the OpenRouter catalog).

To give the agent repo-specific instructions, commit an `AGENTS.md` at the root of the target repo; the agent gets it in its system prompt on every run.

For preferences that apply in every repo, set `OWNER_INSTRUCTIONS_FILE` to a Markdown file. The implementing agent and the reviewer both get it in their system prompt; a repo's own instructions win when they conflict. In Docker, mount it into the `server` container only, for example `./owner-instructions.md:/config/owner-instructions.md:ro`, readable by the container's user. The file is read at startup, so restart the server after editing it. Its content goes to the model provider, so keep secrets out.

## GitHub App

Create the app under your account and install it on selected repositories; installing it opts a repo in.

- Repository permissions: Contents, Issues and Pull requests read/write; Metadata read.
- Events: **Issue comment**, **Pull request**, **Pull request review** and **Pull request review comment**.
- Sign-in: set the Callback URL to `<PUBLIC_URL>/auth/callback`, leave **Request user authorization (OAuth) during installation** unchecked, and generate a client secret; set `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` to the App's client ID and that secret.

In each repo, set the squash merge default commit message to **Pull request title**, so merges produce conventional commits.

## Skills

Add skills with the skills CLI from the repo root, then commit `.agents/skills/` and `skills-lock.json`:

```sh
npx skills add anthropics/skills --skill frontend-design --copy -y -a codex
npx skills update -p
```

Only `SKILL.md` is served to the agent, so pick self-contained skills that run unattended.

## Deployment

Run the Docker image behind a reverse proxy; the app listens on port 3000. The UI and run data require GitHub sign-in by a user in `ALLOWED_SENDER_IDS`; PWA installation files are public, and GitHub calls the webhook with a verified signature.

- Don't buffer or compress `text/event-stream` responses; the status page streams live updates.
- Serve it over HTTPS at `PUBLIC_URL`; this secures the session cookie and enables PWA installation (localhost also supports installation for testing a production UI build).

Run it as two services: the server, which holds the secrets, and a runner, where the agent's tools and its git commands run over SSH. Give secrets to the server only. With Traefik on an external `proxy` network:

```yaml
services:
  server:
    image: <user>/mike-factory:latest
    env_file: stack.env
    environment: { RUNNER_HOST: runner, MIRRORS_DIR: /mirrors }
    volumes: [state:/data, mirrors:/mirrors, ssh:/ssh]
    depends_on: [runner]
    networks: [proxy, default]
    labels:
      - traefik.enable=true
      - traefik.docker.network=proxy
      - traefik.http.services.mike-factory.loadbalancer.server.port=3000
      - traefik.http.routers.mike-factory.rule=Host(`factory.example.com`)
  runner:
    image: <user>/mike-factory:latest
    command: ["/app/runner.sh"]
    cap_drop: [NET_RAW]
    volumes: [work:/data, mirrors:/mirrors:ro, ssh:/ssh:ro]
    networks: [default]
volumes: { state: {}, mirrors: {}, work: {}, ssh: {} }
networks: { proxy: { external: true } }
```

- The runner stays off the `proxy` network: it reaches the internet, but not the proxy or what it fronts.

- The server trusts the runner's host key, kept on `work`, on first connect. If `work` is recreated, the server refuses to start until you delete `ssh/known_hosts` from `state`.
- To switch a single-container deployment, finish or stop open runs first. Its volume becomes `state` and keeps `agent.sqlite`; its `repos/`, `worktrees/` and `pnpm-store/` are unused afterwards.
