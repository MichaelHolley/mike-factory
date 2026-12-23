import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { Connection, localDaemon, RemoteExecutionEnv } from "@earendil-works/pi-env";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { branchName, issueOfBranch } from "../contracts.ts";
import { createWorktrees } from "./worktrees.ts";

const run = promisify(execFile);
const branch = (issue: number) => branchName(issue, "add-greeting");
const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd })).stdout.trim();
const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );
const commit = (cwd: string, message: string) =>
  git(cwd, "-c", "user.name=agent", "-c", "user.email=agent@example.com", "commit", "-qam", message);

const repo = "demo";

let root: string;
let remote: string;
let seed: string;
let dataDir: string;
let worktrees: ReturnType<typeof createWorktrees>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "worktrees-test-"));
  remote = join(root, "remote.git");
  dataDir = join(root, "data");
  seed = join(root, "seed");
  await run("git", ["init", "--bare", "--initial-branch=main", remote]);
  await run("git", ["init", "--initial-branch=main", seed]);
  await writeFile(join(seed, "README.md"), "hello\n");
  await git(seed, "add", "-A");
  await git(seed, "-c", "user.name=seed", "-c", "user.email=seed@example.com", "commit", "-m", "seed");
  await git(seed, "push", remote, "main");
  worktrees = createWorktrees({
    env: new NodeExecutionEnv({ cwd: root }),
    dataDir,
    mirrorDir: join(root, "mirrors"),
    owner: "o",
    remoteUrl: () => remote,
    token: async () => "test-token",
  });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("createWorktrees", () => {
  it("reads a stored attachment, but nothing outside the issue's attachments or behind a link", async () => {
    const folder = join(worktrees.attachmentsPath(repo, 3), "issue");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "build.log"), "ok\n");
    await writeFile(join(dataDir, "secret.txt"), "secret\n");
    await symlink(join(dataDir, "secret.txt"), join(folder, "link.txt"));

    expect(Buffer.from((await worktrees.attachment(repo, 3, "issue/build.log"))!).toString()).toBe("ok\n");
    expect(await worktrees.attachment(repo, 3, "issue/link.txt")).toBeUndefined();
    expect(await worktrees.attachment(repo, 3, "issue/missing.log")).toBeUndefined();
    expect(await worktrees.attachment(repo, 3, "../../../secret.txt")).toBeUndefined();
    expect(await worktrees.attachment("..", 3, "../secret.txt")).toBeUndefined();
  });

  it("stores an attachment in its folder, replacing one of the same name, and nowhere else", async () => {
    await worktrees.storeAttachment(repo, 3, "note-1/shot.png", new Uint8Array([1]));
    await worktrees.storeAttachment(repo, 3, "note-1/shot.png", new Uint8Array([2]));

    expect(await worktrees.attachment(repo, 3, "note-1/shot.png")).toEqual(new Uint8Array([2]));
    await expect(worktrees.storeAttachment(repo, 3, "../note-1/shot.png", new Uint8Array([3]))).rejects.toThrow();
    await expect(worktrees.storeAttachment(repo, 3, "note-1/..", new Uint8Array([3]))).rejects.toThrow();
  });

  it("restores the worktree to a commit from another branch, a conflicted merge, a stale lock and leftover files", async () => {
    const { path } = await worktrees.prepare(repo, 1, { branch: branch(1), openPr: false, defaultBranch: "main" });
    await writeFile(join(path, ".gitignore"), "cache\n");
    await git(path, "add", "-A");
    await commit(path, "reviewed");
    const sha = await worktrees.headSha(repo, 1, branch(1));

    await writeFile(join(path, "cache"), "kept");
    await writeFile(join(path, "README.md"), "ours\n");
    await commit(path, "sneak in");
    await git(path, "checkout", "-q", "-b", "other", sha);
    await writeFile(join(path, "README.md"), "theirs\n");
    await commit(path, "conflict");
    await git(path, "merge", branch(1)).catch(() => {});
    await mkdir(join(path, "scratch"));
    await run("git", ["init", join(path, "scratch")]);

    await writeFile(await git(path, "rev-parse", "--path-format=absolute", "--git-path", "index.lock"), "");

    await worktrees.restore(repo, 1, branch(1), sha);

    expect(await git(path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(branch(1));
    expect(await worktrees.headSha(repo, 1, branch(1))).toBe(sha);
    expect(await git(path, "status", "--porcelain")).toBe("");
    expect(await readFile(join(path, "README.md"), "utf8")).toBe("hello\n");
    expect(await exists(join(path, "cache"))).toBe(true);
    await expect(git(path, "rev-parse", "--verify", "MERGE_HEAD")).rejects.toThrow();
  });

  it("restores without running hooks, and rejects when the branch is moved some other way", async () => {
    const { path } = await worktrees.prepare(repo, 1, { branch: branch(1), openPr: false, defaultBranch: "main" });
    const sha = await worktrees.headSha(repo, 1, branch(1));
    await writeFile(join(path, "README.md"), "sneaked\n");
    await commit(path, "sneak in");
    const sneaked = await worktrees.headSha(repo, 1, branch(1));

    const script = join(
      await git(path, "rev-parse", "--path-format=absolute", "--git-common-dir"),
      "hooks/post-checkout",
    );
    await mkdir(dirname(script), { recursive: true });
    await writeFile(script, `#!/bin/sh\ngit update-ref refs/heads/${branch(1)} ${sneaked}\n`, { mode: 0o755 });

    await worktrees.restore(repo, 1, branch(1), sha);
    expect(await worktrees.headSha(repo, 1, branch(1))).toBe(sha);

    await git(path, "config", "core.fsmonitor", script);
    await expect(worktrees.restore(repo, 1, branch(1), sha)).rejects.toThrow("could not restore");
  });

  it("creates a bare clone and a worktree on the issue branch", async () => {
    const info = await worktrees.prepare(repo, 1, { branch: branch(1), openPr: false, defaultBranch: "main" });
    expect(info).toEqual({
      path: join(dataDir, "worktrees", "demo", "issue-1"),
      branch: branch(1),
      created: true,
      branchKept: false,
    });
    expect(info.path).toBe(worktrees.worktreePath("demo", 1));
    expect(await git(info.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(branch(1));
    expect(await readFile(join(info.path, "README.md"), "utf8")).toBe("hello\n");
    const bare = join(dataDir, "repos", "demo.git");
    expect(await git(bare, "config", "remote.origin.fetch")).toBe("+refs/heads/*:refs/remotes/origin/*");
  });

  it("reads a file from the mirror's default branch, not the agent's branch", async () => {
    await writeFile(join(seed, ".mike.yaml"), "checks: [pnpm test]\n");
    await git(seed, "add", ".mike.yaml");
    await commit(seed, "add settings");
    await git(seed, "push", remote, "main");

    const { path } = await worktrees.prepare(repo, 1, { branch: branch(1), openPr: false, defaultBranch: "main" });
    await writeFile(join(path, ".mike.yaml"), "checks: []\n");
    await commit(path, "drop checks");
    await worktrees.push(repo, branch(1), "main");

    expect(await worktrees.trustedFile(repo, "main", ".mike.yaml")).toBe("checks: [pnpm test]");
    expect(await worktrees.trustedFile(repo, "main", "missing.yaml")).toBeUndefined();
    expect(await worktrees.repos()).toEqual(["demo"]);
  });

  it("reuses an existing worktree and refreshes origin", async () => {
    await worktrees.prepare(repo, 1, { branch: branch(1), openPr: false, defaultBranch: "main" });
    await writeFile(join(worktrees.worktreePath("demo", 1), "wip.txt"), "wip");

    await writeFile(join(seed, "README.md"), "hello again\n");
    await commit(seed, "update readme");
    await git(seed, "push", remote, "main");

    const again = await worktrees.prepare(repo, 1, { branch: branch(1), openPr: false, defaultBranch: "main" });
    expect(again.created).toBe(false);
    expect(await exists(join(again.path, "wip.txt"))).toBe(true);
    expect(await git(again.path, "rev-parse", "origin/main")).toBe(await git(remote, "rev-parse", "main"));
  });

  it("re-adds the worktree from the existing branch when the path is gone", async () => {
    const { path } = await worktrees.prepare(repo, 1, { branch: branch(1), openPr: false, defaultBranch: "main" });
    await writeFile(join(path, "a.txt"), "a");
    await git(path, "add", "a.txt");
    await commit(path, "add a");
    await rm(path, { recursive: true, force: true });

    const again = await worktrees.prepare(repo, 1, { branch: branch(1), openPr: false, defaultBranch: "main" });
    expect(again.created).toBe(true);
    expect(await exists(join(path, "a.txt"))).toBe(true);
    expect(await worktrees.commitsAhead(repo, 1, branch(1), "main")).toBe(1);
  });

  it("starts a new worktree from the remote issue branch only while its PR is open", async () => {
    await worktrees.prepare(repo, 3, { branch: branch(3), openPr: false, defaultBranch: "main" });
    const main = await git(seed, "rev-parse", "HEAD");
    await git(seed, "checkout", "-qb", branch(1));
    await writeFile(join(seed, "README.md"), "resumed\n");
    await commit(seed, "resume");
    await git(seed, "push", remote, branch(1), `${branch(1)}:${branch(2)}`);

    const open = await worktrees.prepare(repo, 1, { branch: branch(1), openPr: true, defaultBranch: "main" });
    const closed = await worktrees.prepare(repo, 2, { branch: branch(2), openPr: false, defaultBranch: "main" });
    expect(await git(open.path, "rev-parse", "HEAD")).toBe(await git(seed, "rev-parse", "HEAD"));
    expect(await git(closed.path, "rev-parse", "HEAD")).toBe(main);
  });

  it("renames a branch only the remote has, and keeps one with a local copy", async () => {
    const pushRemote = (...names: string[]) => git(seed, "push", remote, ...names.map((name) => `main:${name}`));

    await worktrees.prepare(repo, 1, { branch: branch(1), openPr: false, defaultBranch: "main" });
    await pushRemote(branch(1), branch(2), `${branch(2)}-2`, "agent/issue-3");

    expect(await worktrees.availableBranch(repo, 1, branch(1))).toBe(branch(1));
    expect(await worktrees.availableBranch(repo, 2, branch(2))).toBe(`${branch(2)}-3`);
    expect(await worktrees.availableBranch(repo, 4, branch(4))).toBe(branch(4));

    const legacy = await worktrees.availableBranch(repo, 3, "agent/issue-3");
    expect(legacy).not.toBe("agent/issue-3");
    expect(issueOfBranch(legacy)).toBe(3);
  });

  it("renames a remote branch the same way again when the first clone never happened", async () => {
    await git(seed, "push", remote, `main:${branch(1)}`);

    expect(await worktrees.availableBranch(repo, 1, branch(1))).toBe(`${branch(1)}-2`);
    expect(await worktrees.availableBranch(repo, 1, branch(1))).toBe(`${branch(1)}-2`);
  });

  it("fetches through the mirror from a clone whose origin points elsewhere", async () => {
    const bare = join(dataDir, "repos", "demo.git");
    await run("git", ["clone", "--bare", remote, bare]);
    await git(bare, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
    await git(bare, "remote", "set-url", "origin", join(root, "gone.git"));

    const { path } = await worktrees.prepare(repo, 1, { branch: branch(1), openPr: false, defaultBranch: "main" });
    expect(await git(path, "rev-parse", "HEAD")).toBe(await git(remote, "rev-parse", "main"));
  });

  it("keeps parallel issues in separate trees", async () => {
    const [a, b] = await Promise.all([
      worktrees.prepare(repo, 1, { branch: branch(1), openPr: false, defaultBranch: "main" }),
      worktrees.prepare(repo, 2, { branch: branch(2), openPr: false, defaultBranch: "main" }),
    ]);
    await writeFile(join(a.path, "only-a.txt"), "a");
    expect(await exists(join(b.path, "only-a.txt"))).toBe(false);
    expect(await git(b.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(branch(2));
  });

  it("lists uncommitted changes but not ignored files", async () => {
    const { path } = await worktrees.prepare(repo, 1, { branch: branch(1), openPr: false, defaultBranch: "main" });
    expect(await worktrees.uncommitted("demo", 1)).toBe("");
    await writeFile(join(path, ".gitignore"), "build/\n");
    await git(path, "add", ".gitignore");
    await commit(path, "ignore build");
    await mkdir(join(path, "build"));
    await writeFile(join(path, "build", "out.js"), "x");
    expect(await worktrees.uncommitted("demo", 1)).toBe("");
    await writeFile(join(path, "README.md"), "changed\n");
    await mkdir(join(path, "scripts"));
    await writeFile(join(path, "scripts", "check.sh"), "x");
    expect((await worktrees.uncommitted("demo", 1)).split("\n")).toEqual(["M README.md", "?? scripts/check.sh"]);
  });

  it("reads only the latest commit subject on the requested issue branch", async () => {
    const { path } = await worktrees.prepare(repo, 1, { branch: branch(1), openPr: false, defaultBranch: "main" });
    await worktrees.prepare(repo, 2, { branch: branch(2), openPr: false, defaultBranch: "main" });
    expect(await worktrees.latestCommitSubject("demo", 1, branch(1))).toBe("seed");
    await writeFile(join(path, "README.md"), "changed\n");
    await commit(path, "feat(demo)!: change greeting\n\nCommit body, not part of the subject.");
    expect(await worktrees.latestCommitSubject("demo", 1, branch(1))).toBe("feat(demo)!: change greeting");
    expect(await worktrees.latestCommitSubject("demo", 2, branch(2))).toBe("seed");
    await writeFile(join(path, "README.md"), "changed again\n");
    await commit(path, "fix: adjust greeting");
    expect(await worktrees.latestCommitSubject("demo", 1, branch(1))).toBe("fix: adjust greeting");
  });

  it("pushes the issue branch to the remote, twice without error", async () => {
    const { path } = await worktrees.prepare(repo, 1, { branch: branch(1), openPr: false, defaultBranch: "main" });
    await writeFile(join(path, "new.txt"), "x");
    await git(path, "add", "new.txt");
    await commit(path, "feat: new");
    await worktrees.push(repo, branch(1), "main");
    await worktrees.push(repo, branch(1), "main");
    expect(await git(remote, "rev-parse", `refs/heads/${branch(1)}`)).toBe(await git(path, "rev-parse", "HEAD"));
    expect(await git(remote, "rev-parse", "refs/heads/main")).not.toBe(await git(path, "rev-parse", "HEAD"));
  });

  it("prepares and publishes through a remote execution environment", async () => {
    const connection = new Connection({ command: [localDaemon()] });
    try {
      const remoteWorktrees = createWorktrees({
        env: new RemoteExecutionEnv({ connection, id: "pi-env:test", cwd: root }),
        dataDir,
        mirrorDir: join(root, "mirrors"),
        owner: "o",
        remoteUrl: () => remote,
      });
      const { path } = await remoteWorktrees.prepare(repo, 1, {
        branch: branch(1),
        openPr: false,
        defaultBranch: "main",
      });
      await writeFile(join(path, "new.txt"), "x");
      await git(path, "add", "new.txt");
      await commit(path, "feat: new");
      await remoteWorktrees.push(repo, branch(1), "main");
      expect(await git(remote, "rev-parse", `refs/heads/${branch(1)}`)).toBe(await git(path, "rev-parse", "HEAD"));
    } finally {
      connection.close();
    }
  });

  it("publishes without running the agent clone's hooks or fsmonitor with credentials", async () => {
    const { path } = await worktrees.prepare(repo, 1, { branch: branch(1), openPr: false, defaultBranch: "main" });
    const marker = join(root, "planted.log");
    const planted = `#!/bin/sh\nenv >> "${marker}"\n`;
    const bare = join(dataDir, "repos", "demo.git");
    await writeFile(join(root, "fsmonitor.sh"), planted, { mode: 0o755 });
    await writeFile(join(bare, "hooks", "pre-push"), planted, { mode: 0o755 });
    await git(bare, "config", "core.fsmonitor", join(root, "fsmonitor.sh"));
    await writeFile(join(path, "README.md"), "changed\n");
    await commit(path, "feat: change");

    await worktrees.push(repo, branch(1), "main");
    expect(await git(remote, "rev-parse", `refs/heads/${branch(1)}`)).toBe(await git(path, "rev-parse", "HEAD"));
    expect(await readFile(marker, "utf8").catch(() => "")).not.toContain("AUTHORIZATION");
  });

  it("refuses to publish malformed objects", async () => {
    const { path } = await worktrees.prepare(repo, 1, { branch: branch(1), openPr: false, defaultBranch: "main" });
    const tree = await git(path, "rev-parse", "HEAD^{tree}");
    const parent = await git(path, "rev-parse", "HEAD");
    const object = join(root, "bad-commit");
    const who = "agent <agent@example.com>1700000000 +0000";
    await writeFile(object, `tree ${tree}\nparent ${parent}\nauthor ${who}\ncommitter ${who}\n\nbad\n`);
    const bad = await git(path, "hash-object", "-t", "commit", "--literally", "-w", object);
    await git(path, "update-ref", `refs/heads/${branch(1)}`, bad);

    await expect(worktrees.push(repo, branch(1), "main")).rejects.toThrow();
    await expect(git(remote, "rev-parse", "--verify", `refs/heads/${branch(1)}`)).rejects.toThrow();
  });

  it("publishes only the issue branch from a bundle the runner stuffed with tags", async () => {
    class StuffingEnv extends NodeExecutionEnv {
      override exec(...[command, ...rest]: Parameters<NodeExecutionEnv["exec"]>) {
        const stuffed =
          Array.isArray(command) && command[1] === "bundle" ? [...command, "refs/tags/origin/main"] : command;
        return super.exec(stuffed, ...rest);
      }
    }
    const stuffing = createWorktrees({
      env: new StuffingEnv({ cwd: root }),
      dataDir,
      mirrorDir: join(root, "mirrors"),
      owner: "o",
      remoteUrl: () => remote,
    });
    const { path } = await stuffing.prepare(repo, 1, { branch: branch(1), openPr: false, defaultBranch: "main" });
    await writeFile(join(path, "README.md"), "changed\n");
    await commit(path, "feat: change");
    await git(path, "tag", "origin/main");

    await stuffing.push(repo, branch(1), "main");
    expect(await git(join(root, "mirrors", "demo.git"), "tag", "--list")).toBe("");
  });

  it("removes worktree and branch, and is idempotent", async () => {
    const { path } = await worktrees.prepare(repo, 1, { branch: branch(1), openPr: false, defaultBranch: "main" });
    await worktrees.remove("demo", 1);
    await worktrees.remove("demo", 1);
    await worktrees.remove("never-cloned", 9);
    expect(await exists(path)).toBe(false);
    expect(await git(join(dataDir, "repos", "demo.git"), "branch", "--list", branch(1))).toBe("");
    expect(
      (await worktrees.prepare(repo, 1, { branch: branch(1), openPr: false, defaultBranch: "main" })).created,
    ).toBe(true);
  });

  it("lists and removes issues by worktree or by either branch naming", async () => {
    expect(await worktrees.issues("demo")).toEqual([]);
    await worktrees.prepare(repo, 2, { branch: "agent/issue-2", openPr: false, defaultBranch: "main" });
    await worktrees.prepare(repo, 1, { branch: "mike/1-x", openPr: false, defaultBranch: "main" });
    await worktrees.prepare(repo, 12, { branch: "mike/12-x", openPr: false, defaultBranch: "main" });
    const { path } = await worktrees.prepare(repo, 10, { branch: branch(10), openPr: false, defaultBranch: "main" });
    await rm(path, { recursive: true });
    await worktrees.prune("demo");
    expect(await worktrees.issues("demo")).toEqual([1, 2, 10, 12]);
    await worktrees.remove("demo", 10);
    await worktrees.remove("demo", 1);
    await worktrees.remove("demo", 2);
    expect(await worktrees.issues("demo")).toEqual([12]);
  });
});
