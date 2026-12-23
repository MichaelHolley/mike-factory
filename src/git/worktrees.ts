import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { type ExecutionEnv, getOrThrow } from "@earendil-works/pi-durable/env";
import { issueOfBranch, legacyBranchName, restartBranchName, type Worktrees } from "../contracts.ts";
import { MAX_ATTACHMENT_BYTES } from "../github/attachments.ts";

const execFileAsync = promisify(execFile);

const isPathSegment = (value: string) => /^[\w.-]+$/.test(value) && !/^\.+$/.test(value);

/** `<folder>/<name>` of a repo's attachment, in segments that can't leave its directory. */
const isAttachmentPath = (repo: string, path: string) => {
  const segments = [repo, ...path.split("/")];

  return segments.length === 3 && segments.every(isPathSegment);
};

/**
 * The agent's clones and worktrees live in `env` and are only touched through it. The server keeps a trusted mirror per
 * repo, the only place that talks to GitHub with the token; `env` clones from it by path and publishes through a bundle.
 */
export function createWorktrees(opts: {
  env: ExecutionEnv;
  dataDir: string;
  /** Local to the server; `env` must see it, read-only is enough, at the same path. */
  mirrorDir: string;
  owner: string;
  remoteUrl?: (repo: string) => string;
  token?: (repo: string) => Promise<string>;
}): Worktrees {
  const { env: workspace, dataDir, owner } = opts;
  const remoteUrl = opts.remoteUrl ?? ((repo) => `https://github.com/${owner}/${repo}.git`);
  const locks = new Map<string, Promise<unknown>>();

  const barePath = (repo: string) => join(dataDir, "repos", `${repo}.git`);
  const worktreePath = (repo: string, issue: number) => join(dataDir, "worktrees", repo, `issue-${issue}`);
  const mirrorPath = (repo: string) => join(opts.mirrorDir, `${repo}.git`);
  const attachmentsPath = (repo: string, issue: number) => join(dataDir, "attachments", repo, `issue-${issue}`);

  const exists = async (path: string) => getOrThrow(await workspace.exists(path, ctx));
  const createDir = async (path: string) => getOrThrow(await workspace.createDir(path, { recursive: true }, ctx));

  const git = async (cwd: string, args: string[]) => {
    let stdout = "";
    let stderr = "";

    const { exitCode } = getOrThrow(
      await workspace.exec(
        ["git", ...args],
        {
          cwd,
          onOutput: (text, _context, { stream }) => (stream === "stdout" ? (stdout += text) : (stderr += text)),
        },
        ctx,
      ),
    );

    if (exitCode !== 0) throw new Error(`git ${args.join(" ")} failed with exit code ${exitCode}: ${stderr.trim()}`);

    return stdout.trim();
  };

  const mirrorGit = async (cwd: string, args: string[], env: Record<string, string> = {}) => {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env },
    });
    return stdout.trim();
  };

  const authEnv = async (repo: string): Promise<Record<string, string>> => {
    if (!opts.token) return {};

    const basic = Buffer.from(`x-access-token:${await opts.token(repo)}`).toString("base64");
    return {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
    };
  };

  const withLock = <T>(repo: string, task: () => Promise<T>): Promise<T> => {
    const run = (locks.get(repo) ?? Promise.resolve()).then(task);

    locks.set(
      repo,
      run.catch(() => undefined),
    );

    return run;
  };

  const fetchMirror = async (repo: string) => {
    const mirror = mirrorPath(repo);

    const cloned = await access(join(mirror, "HEAD")).then(
      () => true,
      () => false,
    );

    if (!cloned) {
      await mkdir(opts.mirrorDir, { recursive: true });
      await mirrorGit(opts.mirrorDir, ["clone", "--bare", remoteUrl(repo), mirror], await authEnv(repo));
    }

    await mirrorGit(mirror, ["fetch", "--prune", "origin", "+refs/heads/*:refs/heads/*"], await authEnv(repo));
  };

  const ensureRepo = async (repo: string) => {
    const bare = barePath(repo);

    if (!(await exists(join(bare, "HEAD")))) {
      await createDir(dirname(bare));
      // `--no-local` so the clone never hardlinks the mirror's object files when both share a file system. The refspec
      // goes in with the clone, so a crash right after it cannot leave a clone that never fills `origin/*`.
      await git(dirname(bare), [
        "clone",
        "--bare",
        "--no-local",
        "--config",
        "remote.origin.fetch=+refs/heads/*:refs/remotes/origin/*",
        mirrorPath(repo),
        bare,
      ]);
    }

    // Clones made before the mirror existed still fetch from GitHub, without credentials.
    await git(bare, ["remote", "set-url", "origin", mirrorPath(repo)]);
  };

  const refExists = (repo: string, ref: string) =>
    git(barePath(repo), ["rev-parse", "--verify", "--quiet", ref]).then(
      () => true,
      () => false,
    );

  return {
    worktreePath,
    attachmentsPath,

    async attachment(repo, issue, path) {
      if (!isAttachmentPath(repo, path)) return undefined;

      const opened = await workspace.openBinaryReader(
        join(attachmentsPath(repo, issue), path),
        { noFollow: true },
        ctx,
      );
      if (!opened.ok) return undefined;

      const reader = opened.value;

      try {
        const info = await reader.info(ctx);
        if (!info.ok || info.value.size > MAX_ATTACHMENT_BYTES) return undefined;

        const bytes = await reader.read(0, info.value.size, ctx);
        return bytes.ok ? bytes.value : undefined;
      } finally {
        await reader.close(ctx);
      }
    },

    async storeAttachment(repo, issue, path, bytes) {
      if (!isAttachmentPath(repo, path)) throw new Error(`invalid attachment path ${path}`);

      const file = join(attachmentsPath(repo, issue), path);

      await createDir(dirname(file));
      getOrThrow(await workspace.writeFile(file, bytes, ctx));
    },

    availableBranch: (repo, issue, branch) =>
      withLock(repo, async () => {
        const bare = barePath(repo);
        const listHeads = ["for-each-ref", "--format=%(refname)", "refs/heads/"];

        // Never clones: a new clone copies the remote's branches, which a rerun would mistake for local work.
        const cloned = await exists(join(bare, "HEAD"));
        const local = cloned ? (await git(bare, listHeads)).split("\n") : [];

        if (local.includes(`refs/heads/${branch}`) || (await exists(worktreePath(repo, issue)))) return branch;

        await fetchMirror(repo);
        const remote = (await mirrorGit(mirrorPath(repo), listHeads)).split("\n");

        const taken = new Set([...local, ...remote]);
        let name = branch;
        for (let n = 2; taken.has(`refs/heads/${name}`); n++) name = restartBranchName(issue, branch, n);

        return name;
      }),

    prepare: (repo, issue, { branch, openPr, defaultBranch }) =>
      withLock(repo, async () => {
        const path = worktreePath(repo, issue);
        const bare = barePath(repo);

        await fetchMirror(repo);

        // A new clone copies the remote's branches, which hold nothing unpublished.
        const cloned = await exists(join(bare, "HEAD"));
        await ensureRepo(repo);
        await git(bare, ["fetch", "--prune", "origin"]);

        if (await exists(path)) return { path, branch, created: false, branchKept: true };

        await createDir(dirname(path));
        await git(bare, ["worktree", "prune"]);

        const branchExists = await refExists(repo, `refs/heads/${branch}`);

        if (branchExists) {
          await git(bare, ["worktree", "add", path, branch]);
        } else {
          // A closed PR's branch may survive on the remote, already squash-merged, so only an open one is continued.
          const base = openPr && (await refExists(repo, `refs/remotes/origin/${branch}`)) ? branch : defaultBranch;
          await git(bare, ["worktree", "add", "-b", branch, path, `origin/${base}`]);
        }

        return { path, branch, created: true, branchKept: cloned && branchExists };
      }),

    async trustedFile(repo, branch, path) {
      const mirror = mirrorPath(repo);
      const ref = `refs/heads/${branch}`;

      if (!(await mirrorGit(mirror, ["ls-tree", "--name-only", ref, "--", path]))) return undefined;
      return mirrorGit(mirror, ["cat-file", "blob", `${ref}:${path}`]);
    },

    uncommitted: (repo, issue) => git(worktreePath(repo, issue), ["status", "--porcelain", "--untracked-files=all"]),

    async restore(repo, issue, branch, sha) {
      const path = worktreePath(repo, issue);

      // A git command killed by `/mike stop` leaves its lock behind, and nothing else runs git here during a restore.
      const lock = await git(path, ["rev-parse", "--path-format=absolute", "--git-path", "index.lock"]);
      await workspace.remove(lock, { force: true }, ctx);

      await git(path, ["-c", "core.hooksPath=/dev/null", "checkout", "--force", "-B", branch, sha]);
      await git(path, ["clean", "-ffd"]);

      // Hooks are not the only git config that runs commands, and what the branch points at is what gets published.
      const head = await git(path, ["rev-parse", `refs/heads/${branch}`]);
      if (head !== sha) throw new Error(`could not restore ${branch} to ${sha}: it is at ${head}`);
    },

    latestCommitSubject: (repo, issue, branch) => git(worktreePath(repo, issue), ["log", "-1", "--format=%s", branch]),

    // Under the repo lock because a mirror fetch with `--prune` would drop the branch before it is pushed.
    push: (repo, branch, defaultBranch) =>
      withLock(repo, async () => {
        const ref = `refs/heads/${branch}`;
        const bundle = getOrThrow(await workspace.createTempFile({ prefix: "publish-", suffix: ".bundle" }, ctx));
        const local = await mkdtemp(join(tmpdir(), "publish-"));

        try {
          await git(barePath(repo), ["bundle", "create", bundle, `refs/remotes/origin/${defaultBranch}..${ref}`]);

          const localBundle = join(local, "issue.bundle");
          await writeFile(localBundle, getOrThrow(await workspace.readBinaryFile(bundle, ctx)));

          const mirror = mirrorPath(repo);

          await mirrorGit(mirror, [
            "-c",
            "fetch.fsckObjects=true",
            "fetch",
            "--no-tags",
            localBundle,
            `+${ref}:${ref}`,
          ]);

          await mirrorGit(mirror, ["push", "origin", `${ref}:${ref}`], await authEnv(repo));
        } finally {
          await workspace.remove(bundle, { force: true }, ctx);
          await rm(local, { recursive: true, force: true });
        }
      }),

    headSha: (repo, issue, branch) => git(worktreePath(repo, issue), ["rev-parse", `refs/heads/${branch}`]),

    async commitsAhead(repo, issue, branch, defaultBranch) {
      const count = await git(worktreePath(repo, issue), ["rev-list", "--count", `origin/${defaultBranch}..${branch}`]);
      return Number(count);
    },

    remove: (repo, issue) =>
      withLock(repo, async () => {
        const bare = barePath(repo);
        if (!(await exists(join(bare, "HEAD")))) return;

        const path = worktreePath(repo, issue);
        if (await exists(path)) await git(bare, ["worktree", "remove", "--force", path]);

        await git(bare, ["worktree", "prune"]);

        const branches = await git(bare, [
          "for-each-ref",
          "--format=%(refname:short)",
          `refs/heads/mike/${issue}-*`,
          `refs/heads/${legacyBranchName(issue)}`,
        ]);

        for (const branch of branches.split("\n").filter((name) => issueOfBranch(name) === issue))
          await git(bare, ["branch", "-D", branch]);
      }),

    // From the server's mirrors, not the runner's directories, so the runner can't plant repo names.
    async repos() {
      const names = await readdir(opts.mirrorDir).catch(() => []);
      return names.flatMap((name) => (name.endsWith(".git") ? [name.slice(0, -4)] : [])).sort();
    },

    async issues(repo) {
      const numbers = new Set<number>();

      const dirs = await workspace.listDir(join(dataDir, "worktrees", repo), ctx);
      for (const { name } of dirs.ok ? dirs.value : []) {
        const match = /^issue-(\d+)$/.exec(name);
        if (match) numbers.add(Number(match[1]));
      }

      if (await exists(join(barePath(repo), "HEAD"))) {
        const branches = await git(barePath(repo), [
          "branch",
          "--list",
          "mike/*",
          "agent/issue-*",
          "--format=%(refname:short)",
        ]);

        for (const branch of branches.split("\n")) {
          const issue = issueOfBranch(branch);
          if (issue !== undefined) numbers.add(issue);
        }
      }

      return [...numbers].sort((a, b) => a - b);
    },

    prune: (repo) =>
      withLock(repo, async () => {
        if (await exists(join(barePath(repo), "HEAD"))) await git(barePath(repo), ["worktree", "prune"]);
      }),
  };
}
