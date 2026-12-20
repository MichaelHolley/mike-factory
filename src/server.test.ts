import { createHmac } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthConfig } from "./auth.ts";
import type { IssueService } from "./contracts.ts";
import type { IssuePhase, RunStatus } from "./runStatus.ts";
import type { WebhookConfig } from "./github/webhooks.ts";
import { createServer } from "./server.ts";

const secret = "test-secret";
const config: WebhookConfig = { owner: "acme", allowedSenderIds: [42] };

function setup(uiDir = join(tmpdir(), "mike-factory-no-such-ui"), auth?: AuthConfig) {
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  };
  const notify = () => listeners.forEach((listener) => listener());
  const service: IssueService = {
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    feedback: vi.fn(async () => {}),
    message: vi.fn(async () => "steered" as const),
    prState: vi.fn(async () => {}),
    sweep: vi.fn(async () => {}),
    status: vi.fn(async () => []),
    transcript: vi.fn(async () => undefined),
    attachment: vi.fn(async () => undefined),
    subscribeStatus: vi.fn(subscribe),
    watchTranscript: vi.fn(async () => undefined),
    watchReviews: vi.fn(async () => undefined),
  };
  const log = vi.fn();
  const shutdown = new AbortController();
  const app = createServer({
    service,
    webhook: { config, secret },
    log,
    auth,
    uiDir,
    shutdownSignal: shutdown.signal,
  });
  const post = (senderId: number, signature?: string) => {
    const body = JSON.stringify({
      action: "created",
      comment: { id: 5, body: "/mike" },
      issue: { number: 12 },
      repository: { name: "widgets", owner: { login: "acme" } },
      sender: { id: senderId },
    });
    return app.request("/webhooks/github", {
      method: "POST",
      body,
      headers: {
        "x-github-event": "issue_comment",
        "x-github-delivery": "delivery-1",
        "x-hub-signature-256": signature ?? `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
      },
    });
  };
  return { app, service, log, post, notify, listeners, shutdown, subscribe };
}

/** Reads `data:` events from an SSE response, one per call. */
function sseEvents(response: Response) {
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  return {
    async next(): Promise<unknown> {
      for (;;) {
        const end = buffer.indexOf("\n\n");
        if (end >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = block.split("\n").find((line) => line.startsWith("data: "));
          if (data) return JSON.parse(data.slice("data: ".length));
          continue;
        }
        const { done, value } = await reader.read();
        if (done) return undefined;
        buffer += value;
      }
    },
  };
}

describe("webhook server", () => {
  it("starts the issue for a valid signed event", async () => {
    const { post, service } = setup();
    expect((await post(42)).status).toBe(202);
    expect(service.start).toHaveBeenCalledWith({
      kind: "start",
      repo: "widgets",
      issue: 12,
      requestId: "comment-5",
      instructions: "",
      reviewer: "",
    });
  });

  it("acknowledges ignored events with 202 and rejects bad signatures with 401", async () => {
    const { post, service, log } = setup();
    expect((await post(7)).status).toBe(202);
    expect(log).toHaveBeenCalledWith("webhook ignored", expect.objectContaining({ deliveryId: "delivery-1" }));
    expect((await post(42, "sha256=deadbeef")).status).toBe(401);
    expect(service.start).not.toHaveBeenCalled();
  });

  it("serves a run's conversation, and 404s when there is none", async () => {
    const { app, service } = setup();
    expect((await app.request("/status/widgets/12/conversation")).status).toBe(404);
    expect((await app.request("/status/widgets/abc/conversation")).status).toBe(404);

    vi.mocked(service.transcript).mockResolvedValue([{ kind: "assistant", text: "Done." }]);
    const response = await app.request("/status/widgets/12/conversation");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([{ kind: "assistant", text: "Done." }]);
    expect(service.transcript).toHaveBeenLastCalledWith("widgets", 12);
  });

  it("serves the conversation as a JSON attachment with ?download=1", async () => {
    const { app, service } = setup();
    const transcript = [{ kind: "assistant" as const, text: "Done." }];
    vi.mocked(service.transcript).mockResolvedValue(transcript);
    const response = await app.request("/status/widgets/12/conversation?download=1");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Disposition")).toBe(
      'attachment; filename="widgets-issue-12-conversation.json"',
    );
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.text()).toBe(JSON.stringify(transcript, null, 2));
  });

  it("opens attached images in the browser and downloads every other file", async () => {
    const { app, service } = setup();
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR4nGP4z8DwH4QZYAwAR8oH+WdZbrcAAAAASUVORK5CYII=",
      "base64",
    );
    vi.mocked(service.attachment).mockImplementation(async (_repo, _issue, path) =>
      path.endsWith(".png") ? png : Buffer.from("<script>alert(1)</script>"),
    );

    const image = await app.request("/status/widgets/12/files/issue/image-1.png");
    expect(image.headers.get("Content-Type")).toBe("image/png");
    expect(image.headers.get("Content-Disposition")).toBe('inline; filename="image-1.png"');
    expect(Buffer.from(await image.arrayBuffer())).toEqual(png);
    expect(service.attachment).toHaveBeenLastCalledWith("widgets", 12, "issue/image-1.png");

    const page = await app.request("/status/widgets/12/files/issue/page.html");
    expect(page.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(page.headers.get("Content-Disposition")).toBe('attachment; filename="page.html"');
    expect(page.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");

    vi.mocked(service.attachment).mockResolvedValue(undefined);
    expect((await app.request("/status/widgets/12/files/issue/gone.log")).status).toBe(404);
  });

  it("streams the full run list first, then only the changed tail", async () => {
    const { app, service, notify, listeners, shutdown } = setup();
    const run = (issue: number, phase: IssuePhase): RunStatus => ({
      repo: "widgets",
      issue,
      issueUrl: "",
      title: null,
      branch: "",
      phase,
      attempts: 0,
      costUsd: 0,
      model: null,
      thinkingLevel: null,
      prUrl: null,
      prState: null,
      lastError: null,
      agentReviews: { done: 0, costUsd: 0, findings: [] },
      startedAt: null,
      updatedAt: null,
    });
    vi.mocked(service.status).mockResolvedValue([run(1, "merged"), run(2, "queued")]);
    const response = await app.request("/status/stream");
    expect(response.headers.get("Content-Type")).toBe("text/event-stream");
    expect(response.headers.get("X-Accel-Buffering")).toBe("no");
    expect(response.headers.get("Connection")).toBe("close");
    const events = sseEvents(response);
    expect(await events.next()).toEqual({ from: 0, items: [run(1, "merged"), run(2, "queued")] });

    notify();
    await vi.waitFor(() => expect(service.status).toHaveBeenCalledTimes(2));
    vi.mocked(service.status).mockResolvedValue([run(1, "merged"), run(2, "implement"), run(3, "queued")]);
    notify();
    expect(await events.next()).toEqual({ from: 1, items: [run(2, "implement"), run(3, "queued")] });

    vi.mocked(service.status).mockResolvedValue([run(1, "merged")]);
    notify();
    expect(await events.next()).toEqual({ from: 1, items: [] });

    shutdown.abort();
    expect(await events.next()).toBeUndefined();
    expect(listeners.size).toBe(0);
  });

  it("ends the stream and unsubscribes when the client is gone before it starts", async () => {
    const { app, listeners } = setup();
    const gone = new AbortController();
    gone.abort();
    await app.request(new Request("http://localhost/status/stream", { signal: gone.signal }));
    await vi.waitFor(() => expect(listeners.size).toBe(0));
  });

  it("streams a run's conversation, and 404s when there is none", async () => {
    const { app, service, subscribe, shutdown } = setup();
    expect((await app.request("/status/widgets/12/conversation/stream")).status).toBe(404);
    expect((await app.request("/status/widgets/abc/conversation/stream")).status).toBe(404);

    vi.mocked(service.watchTranscript).mockImplementation(async (_repo, _issue, listener) => ({
      items: async () => [{ kind: "assistant", text: "Done." }],
      stop: subscribe(listener),
    }));
    const response = await app.request("/status/widgets/12/conversation/stream");
    expect(response.status).toBe(200);
    expect(await sseEvents(response).next()).toEqual({ from: 0, items: [{ kind: "assistant", text: "Done." }] });
    expect(service.watchTranscript).toHaveBeenCalledWith("widgets", 12, expect.any(Function));
    shutdown.abort();
  });

  describe("POST /status/:repo/:issue/messages", () => {
    const id = "6f1c2a3b-4d5e-4f60-8a9b-0c1d2e3f4a5b";
    const file = (name: string, size = 3) => new File([new Uint8Array(size).fill(97)], name);

    const form = (fields: { id?: string; text?: string }, files: File[] = []) => {
      const body = new FormData();

      for (const [key, value] of Object.entries(fields)) if (value !== undefined) body.append(key, value);
      for (const upload of files) body.append("files", upload);

      return body;
    };

    const send = (
      app: ReturnType<typeof setup>["app"],
      body: FormData | string,
      headers: Record<string, string> = { "x-mike-request": "1" },
    ) => app.request("/status/widgets/12/messages", { method: "POST", body, headers });

    it.each([
      { fields: { id: "not-a-uuid", text: "hi" } },
      { fields: { id, text: "   " } },
      { fields: { id, text: "x".repeat(8_001) } },
      { fields: { id } },
      { fields: { text: "hi" } },
    ])("rejects $fields with 400", async ({ fields }) => {
      const { app, service } = setup();
      expect((await send(app, form(fields))).status).toBe(400);
      expect(service.message).not.toHaveBeenCalled();
    });

    it("rejects a request without the custom header, which a cross-site page can't send", async () => {
      const { app, service } = setup();
      const response = await send(app, form({ id, text: "hi" }), {});
      expect(response.status).toBe(403);
      expect(service.message).not.toHaveBeenCalled();
    });

    it("rejects a body that isn't multipart with 415", async () => {
      const { app, service } = setup();
      const response = await send(app, JSON.stringify({ id, text: "hi" }), {
        "x-mike-request": "1",
        "content-type": "application/json",
      });
      expect(response.status).toBe(415);
      expect(service.message).not.toHaveBeenCalled();
    });

    it.each([
      { files: Array.from({ length: 6 }, (_, index) => file(`${index}.txt`)), message: "attach at most 5 files" },
      { files: [file("big.bin", 10 * 1024 * 1024 + 1)], message: "big.bin is over 10 MiB" },
    ])("rejects over-limit files with 413: $message", async ({ files, message }) => {
      const { app, service } = setup();
      const response = await send(app, form({ id }, files));
      expect(response.status).toBe(413);
      expect(await response.text()).toBe(message);
      expect(service.message).not.toHaveBeenCalled();
    });

    it("rejects a body over the files' combined limit before reading it", async () => {
      const { app, service } = setup();
      const response = await send(app, "x", {
        "x-mike-request": "1",
        "content-type": "multipart/form-data; boundary=x",
        "content-length": String(60 * 1024 * 1024),
      });
      expect(response.status).toBe(413);
      expect(service.message).not.toHaveBeenCalled();
    });

    it("passes the message on with 202, and 404s for an unknown run", async () => {
      const { app, service, log } = setup();
      const response = await send(app, form({ id, text: "  Use tabs  " }));
      expect(response.status).toBe(202);
      expect(await response.json()).toEqual({ result: "steered" });
      expect(service.message).toHaveBeenCalledWith({ repo: "widgets", issue: 12, id, text: "Use tabs" });
      expect(JSON.stringify(log.mock.calls)).not.toContain("Use tabs");

      vi.mocked(service.message).mockResolvedValue("not_found");
      expect((await send(app, form({ id, text: "hi" }))).status).toBe(404);
    });

    it("passes on a message of only files", async () => {
      const { app, service } = setup();
      const response = await send(app, form({ id }, [file("shot one.png"), file("build.log")]));
      expect(response.status).toBe(202);
      expect(service.message).toHaveBeenCalledWith({
        repo: "widgets",
        issue: 12,
        id,
        text: "",
        files: [
          { name: "shot one.png", bytes: new Uint8Array([97, 97, 97]) },
          { name: "build.log", bytes: new Uint8Array([97, 97, 97]) },
        ],
      });
    });
  });

  it("with auth, rejects signed-out requests, except the webhook", async () => {
    const { app, post } = setup(undefined, {
      clientId: "client",
      publicUrl: "https://factory.example.com",
      sessionKey: "key",
      allowedUserIds: [42],
      signIn: async () => ({ id: 42, login: "mike" }),
    });

    expect((await app.request("/status")).status).toBe(401);
    expect((await post(42)).status).toBe(202);
  });

  it("returns 404 for everything else", async () => {
    const { app } = setup();
    expect((await app.request("/")).status).toBe(404);
    expect((await app.request("/webhooks/github")).status).toBe(404);
  });
});

describe("web UI", () => {
  let uiDir: string | undefined;
  afterEach(() => {
    if (uiDir) rmSync(uiDir, { recursive: true, force: true });
    uiDir = undefined;
  });

  function builtUi() {
    uiDir = mkdtempSync(join(tmpdir(), "ui-"));
    cpSync(new URL("../web/public", import.meta.url), uiDir, { recursive: true });
    mkdirSync(join(uiDir, "assets"));
    writeFileSync(join(uiDir, "index.html"), "<!doctype html><title>runs</title>");
    writeFileSync(join(uiDir, "assets", "app.js"), "console.log(1)");
    return uiDir;
  }

  it("serves index.html for client routes and files under /assets", async () => {
    const { app } = setup(builtUi());
    const page = await app.request("/runs/x/1");
    expect(page.status).toBe(200);
    expect(page.headers.get("Cache-Control")).toBe("no-store");
    expect(await page.text()).toContain("<title>runs</title>");
    expect(await (await app.request("/assets/app.js")).text()).toBe("console.log(1)");
  });

  it("serves install files without a session while keeping the UI and run data protected", async () => {
    const { app } = setup(builtUi(), {
      clientId: "client",
      publicUrl: "https://factory.example.com",
      sessionKey: "key",
      allowedUserIds: [42],
      signIn: async () => ({ id: 42, login: "mike" }),
    });

    const response = await app.request("/manifest.webmanifest");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/manifest+json");
    const manifest = (await response.json()) as {
      start_url: string;
      icons: { src: string; sizes: string }[];
    };

    expect(manifest).toMatchObject({
      id: "/",
      name: "mike-factory",
      start_url: "/",
      scope: "/",
      display: "standalone",
    });

    expect(manifest.icons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sizes: "192x192", purpose: "any" }),
        expect.objectContaining({ sizes: "512x512", purpose: "any maskable" }),
      ]),
    );

    for (const icon of [...manifest.icons, { src: "/icons/icon-180.png", sizes: "180x180" }]) {
      const response = await app.request(icon.src);
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("image/png");
      const bytes = Buffer.from(await response.arrayBuffer());

      expect(bytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      expect(`${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`).toBe(icon.sizes);
    }

    const worker = await app.request("/sw.js");
    expect(worker.status).toBe(200);
    expect(worker.headers.get("Content-Type")).toMatch(/javascript/);
    expect(worker.headers.get("Cache-Control")).toBe("no-cache");
    expect(await worker.text()).toContain('self.addEventListener("fetch"');

    const favicon = await app.request("/icons/icon.svg");
    expect(favicon.status).toBe(200);
    expect(favicon.headers.get("Content-Type")).toContain("image/svg+xml");

    for (const path of ["/", "/runs/x/1", "/assets/app.js", "/status", "/auth/me", "/icons/private.png"]) {
      expect((await app.request(path)).status).toBe(401);
    }

    const launch = await app.request(manifest.start_url, { headers: { accept: "text/html" } });
    expect(launch.headers.get("Location")).toBe("/auth/login?next=%2F");
  });

  it("returns 404 rather than the app shell for a missing installation file", async () => {
    const dir = builtUi();
    const { app } = setup(dir);
    rmSync(join(dir, "sw.js"));

    const response = await app.request("/sw.js");
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("not found");
  });

  it("keeps the webhook and /status routes ahead of the UI", async () => {
    const { app, post, service } = setup(builtUi());
    expect((await post(42)).status).toBe(202);
    expect(service.start).toHaveBeenCalled();
    expect(await (await app.request("/status")).json()).toEqual([]);
  });
});
