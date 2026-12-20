import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { imageHeader } from "./agent/images.ts";
import { useGitHubAuth, type AuthConfig } from "./auth.ts";
import { MAX_ATTACHMENTS } from "./agent/tasks/attachments.ts";
import type { IssueService, Upload } from "./contracts.ts";
import { MAX_ATTACHMENT_BYTES } from "./github/attachments.ts";
import { InvalidSignatureError, verifyWebhook, type WebhookConfig } from "./github/webhooks.ts";

export interface ServerDeps {
  service: IssueService;
  /** Serves `/webhooks/github`; without it the server has no GitHub integration. */
  webhook?: { config: WebhookConfig; secret: string };
  log: (msg: string, data?: object) => void;
  /** Protects the UI and run data; the webhook, sign-in flow and PWA installation files stay public. */
  auth?: AuthConfig;
  uiDir?: string;
  /** Ends open live streams so `server.close()` can finish. */
  shutdownSignal?: AbortSignal;
}

const THROTTLE_MS = 500;
const MAX_MESSAGE_CHARS = 8_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PING_MS = 20_000;
const RETRY_MS = 5_000;
// Room for the id, the text and the multipart framing on top of the files.
const MAX_MESSAGE_BYTES = MAX_ATTACHMENTS * MAX_ATTACHMENT_BYTES + 64 * 1024;
const MAX_FILE_MIB = MAX_ATTACHMENT_BYTES / 1024 / 1024;

const DEFAULT_UI_DIR = fileURLToPath(new URL("../web/dist", import.meta.url));
const PWA_FILES = [
  "/manifest.webmanifest",
  "/sw.js",
  "/icons/icon.svg",
  "/icons/icon-180.png",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
];

export function createServer({
  service,
  webhook,
  log,
  auth,
  uiDir = DEFAULT_UI_DIR,
  shutdownSignal,
}: ServerDeps): Hono {
  const app = new Hono();

  // Browsers may fetch installation metadata without the user's session. Expose only these exact files.
  if (existsSync(uiDir)) {
    for (const path of PWA_FILES) {
      app.get(
        path,
        async (c, next) => {
          c.header("Cache-Control", "no-cache");
          await next();
        },
        serveStatic({ root: uiDir }),
        (c) => c.notFound(),
      );
    }
  }

  if (auth) useGitHubAuth(app, auth, log);

  /**
   * Streams `{ from, items }` events: the full list first, then only the tail from the first item that changed.
   * Responds 404 when `watch` returns undefined, and stops the watch when the stream ends.
   */
  const liveList = async <T>(
    c: Context,
    watch: (onChange: () => void) => Promise<{ items(): Promise<T[]>; stop(): void } | undefined>,
  ) => {
    let wake = () => {};
    let changed = false;

    const live = await watch(() => {
      changed = true;
      wake();
    });

    if (!live) return c.text("not found", 404);

    c.header("X-Accel-Buffering", "no");

    const response = streamSSE(
      c,
      async (stream) => {
        const ended = () => stream.aborted || c.req.raw.signal.aborted || shutdownSignal?.aborted === true;

        const end = () => {
          stream.abort();
          wake();
        };

        stream.onAbort(end);
        // On Node, `onAbort` misses clients that leave before the response body is read.
        c.req.raw.signal.addEventListener("abort", end);
        shutdownSignal?.addEventListener("abort", end);

        const ping = setInterval(() => void stream.write(": ping\n\n"), PING_MS);
        let sent: string[] | undefined;

        try {
          while (!ended()) {
            changed = false;
            const loadedAt = Date.now();
            const items = (await live.items()).map((item) => JSON.stringify(item));

            let from = 0;
            while (sent && from < items.length && items[from] === sent[from]) from++;

            if (!sent || from < Math.max(items.length, sent.length)) {
              await stream.writeSSE({
                data: `{"from":${from},"items":[${items.slice(from).join(",")}]}`,
                retry: sent ? undefined : RETRY_MS,
              });
            }

            sent = items;

            if (!changed && !ended()) await new Promise<void>((resolve) => (wake = resolve));

            if (ended()) break;

            await stream.sleep(Math.max(0, loadedAt + THROTTLE_MS - Date.now()));
          }
        } finally {
          clearInterval(ping);
          live.stop();
          c.req.raw.signal.removeEventListener("abort", end);
          shutdownSignal?.removeEventListener("abort", end);
        }
      },
      async (error) => log("live stream failed", { path: c.req.path, error: error.message }),
    );

    // A kept-alive socket left over after shutdown aborts the stream would hold `server.close()` until its keep-alive timeout.
    response.headers.set("Connection", "close");
    return response;
  };

  if (webhook)
    app.post("/webhooks/github", async (c) => {
      const rawBody = await c.req.text();
      const deliveryId = c.req.header("x-github-delivery") ?? "";

      let action;

      try {
        action = await verifyWebhook({
          event: c.req.header("x-github-event") ?? "",
          signature: c.req.header("x-hub-signature-256") ?? "",
          rawBody,
          secret: webhook.secret,
          config: webhook.config,
        });
      } catch (error) {
        if (error instanceof InvalidSignatureError) {
          log("webhook rejected", { deliveryId, reason: "invalid signature" });
          return c.text("invalid signature", 401);
        }

        throw error;
      }

      if (action.kind === "ignore") log("webhook ignored", { deliveryId, reason: action.reason });
      else if (action.kind === "start") await service.start(action);
      else if (action.kind === "stop" || action.kind === "pr-stop") await service.stop(action);
      else if (action.kind === "feedback") await service.feedback(action);
      else await service.prState(action);

      return c.body(null, 202);
    });

  app.post(
    "/status/:repo/:issue/messages",
    async (c, next) => {
      // Multipart needs no CORS preflight, but a custom header does, and this server never allows one.
      if (c.req.header("x-mike-request") !== "1") return c.text("missing X-Mike-Request header", 403);

      return next();
    },
    bodyLimit({
      maxSize: MAX_MESSAGE_BYTES,
      onError: (c) => c.text(`attach at most ${MAX_ATTACHMENTS} files of ${MAX_FILE_MIB} MiB each`, 413),
    }),
    async (c) => {
      const repo = c.req.param("repo");
      const issue = Number(c.req.param("issue"));
      if (!Number.isInteger(issue)) return c.text("not found", 404);

      if (!/^multipart\/form-data\b/i.test(c.req.header("content-type") ?? ""))
        return c.text("expected multipart/form-data", 415);

      const form = await c.req.formData().catch(() => undefined);
      if (!form) return c.text("malformed form data", 400);

      const id = form.get("id");
      const text = form.get("text") ?? "";
      const files = form.getAll("files");

      if (typeof id !== "string" || !UUID.test(id)) return c.text("id must be a UUID", 400);

      if (typeof text !== "string" || text.length > MAX_MESSAGE_CHARS)
        return c.text(`text must be at most ${MAX_MESSAGE_CHARS} characters`, 400);

      if (!files.every((file) => file instanceof File)) return c.text("files must be files", 400);

      if (files.length > MAX_ATTACHMENTS) return c.text(`attach at most ${MAX_ATTACHMENTS} files`, 413);

      const large = files.find((file) => file.size > MAX_ATTACHMENT_BYTES);
      if (large) return c.text(`${large.name} is over ${MAX_FILE_MIB} MiB`, 413);

      if (!text.trim() && files.length === 0) return c.text("send text, files or both", 400);

      const uploads: Upload[] = await Promise.all(
        files.map(async (file) => ({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) })),
      );

      const result = await service.message({
        repo,
        issue,
        id,
        text: text.trim(),
        ...(uploads.length > 0 && { files: uploads }),
      });

      log("message received", { repo, issue, id, files: uploads.length, result });

      if (result === "not_found") return c.text("not found", 404);

      return c.json({ result }, 202);
    },
  );

  app.get("/status", async (c) => c.json(await service.status()));

  app.get("/status/stream", (c) =>
    liveList(c, async (onChange) => ({ items: () => service.status(), stop: service.subscribeStatus(onChange) })),
  );

  app.get("/status/:repo/:issue/conversation/stream", async (c) => {
    const repo = c.req.param("repo");
    const issue = Number(c.req.param("issue"));
    if (!Number.isInteger(issue)) return c.text("not found", 404);

    return liveList(c, (onChange) => service.watchTranscript(repo, issue, onChange));
  });

  app.get("/status/:repo/:issue/reviews/stream", async (c) => {
    const repo = c.req.param("repo");
    const issue = Number(c.req.param("issue"));
    if (!Number.isInteger(issue)) return c.text("not found", 404);

    return liveList(c, (onChange) => service.watchReviews(repo, issue, onChange));
  });

  app.get("/status/:repo/:issue/conversation", async (c) => {
    const issue = Number(c.req.param("issue"));
    if (!Number.isInteger(issue)) return c.text("not found", 404);

    const transcript = await service.transcript(c.req.param("repo"), issue);
    if (!transcript) return c.text("not found", 404);

    if (c.req.query("download") === "1") {
      const repo = c.req.param("repo").replace(/[^a-zA-Z0-9._-]/g, "_");

      c.header("Content-Disposition", `attachment; filename="${repo}-issue-${issue}-conversation.json"`);
      c.header("Cache-Control", "no-store");
      return c.body(JSON.stringify(transcript, null, 2), 200, { "Content-Type": "application/json; charset=UTF-8" });
    }

    return c.json(transcript);
  });

  app.get("/status/:repo/:issue/files/:folder/:name", async (c) => {
    const { repo, folder, name } = c.req.param();
    const issue = Number(c.req.param("issue"));
    if (!Number.isInteger(issue)) return c.text("not found", 404);

    const bytes = await service.attachment(repo, issue, `${folder}/${name}`);
    if (!bytes) return c.text("not found", 404);

    // The runner can rewrite these files, so only raster images it can't disguise open in the browser, and nothing runs.
    const image = imageHeader(bytes)?.mimeType;

    c.header("Content-Security-Policy", "default-src 'none'; sandbox");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Cache-Control", "no-store");
    c.header("Content-Disposition", `${image ? "inline" : "attachment"}; filename="${name}"`);

    return c.body(new Uint8Array(bytes), 200, { "Content-Type": image ?? "application/octet-stream" });
  });

  if (existsSync(uiDir)) {
    app.use("/assets/*", serveStatic({ root: uiDir }));
    app.get(
      "*",
      async (c, next) => {
        c.header("Cache-Control", "no-store");
        await next();
      },
      serveStatic({ root: uiDir, path: "index.html" }),
    );
  }

  app.notFound((c) => c.text("not found", 404));

  app.onError((error, c) => {
    log("request failed", { path: c.req.path, error: error.message });
    return c.text("internal error", 500);
  });

  return app;
}
