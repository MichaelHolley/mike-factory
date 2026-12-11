import { createHmac, randomBytes } from "node:crypto";
import type { Context, Hono } from "hono";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import type { CookieOptions } from "hono/utils/cookie";
import { SignInError, type GitHubUser } from "./github/oauth.ts";

export interface AuthConfig {
  clientId: string;
  /** Base URL the browser reaches the app on; the callback is `<publicUrl>/auth/callback`. */
  publicUrl: string;
  sessionKey: string;
  allowedUserIds: number[];
  signIn: (code: string) => Promise<GitHubUser>;
}

const SESSION_COOKIE = "mike_session";
const STATE_COOKIE = "mike_oauth";
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const STATE_SECONDS = 10 * 60;
const PUBLIC_PATHS = new Set(["/webhooks/github", "/auth/login", "/auth/callback"]);
const SAME_ORIGIN = "http://same-origin.invalid";

/** Derived from the client secret so sessions survive restarts without another setting. */
export const sessionKey = (clientSecret: string) =>
  createHmac("sha256", clientSecret).update("mike-factory session").digest("hex");

/** Only same-origin paths, so `next` can't send the browser to another site. */
export function safeNext(next: string | undefined): string {
  // Resolved the way a browser resolves a Location header, which strips tabs and newlines and reads `\` as `/`.
  const url = URL.parse(next ?? "", SAME_ORIGIN);
  const path = url ? url.pathname + url.search : "";

  // Dot segments can collapse `/.//evil.example` to a protocol-relative `//evil.example`.
  if (url?.origin !== SAME_ORIGIN || path.startsWith("//")) return "/";

  return path;
}

/** Requires a GitHub sign-in by an allowlisted user for every route except the webhook and the sign-in flow. */
export function useGitHubAuth(app: Hono, config: AuthConfig, log: (msg: string, data?: object) => void) {
  const callbackUrl = `${config.publicUrl}/auth/callback`;
  const secure = config.publicUrl.startsWith("https:");
  const cookie: CookieOptions = { httpOnly: true, sameSite: "Lax", secure };
  const stateCookie: CookieOptions = { ...cookie, path: "/auth" };

  const signedInUser = async (c: Context) => {
    const value = await getSignedCookie(c, config.sessionKey, SESSION_COOKIE);
    if (!value) return undefined;

    const [id, expiresAt] = value.split(":").map(Number);
    if (!id || !expiresAt || expiresAt < Date.now()) return undefined;

    return config.allowedUserIds.includes(id) ? id : undefined;
  };

  app.use("*", async (c, next) => {
    if (PUBLIC_PATHS.has(c.req.path)) return next();

    if (await signedInUser(c)) return next();

    // fetch and EventSource can't follow a redirect to github.com, so only page loads get one.
    if (!c.req.header("accept")?.includes("text/html")) return c.text("unauthorized", 401);

    const url = new URL(c.req.url);

    return c.redirect(`/auth/login?next=${encodeURIComponent(url.pathname + url.search)}`);
  });

  app.get("/auth/login", async (c) => {
    const state = randomBytes(16).toString("hex");
    const next = safeNext(c.req.query("next"));

    await setSignedCookie(c, STATE_COOKIE, `${state}:${next}`, config.sessionKey, {
      ...stateCookie,
      maxAge: STATE_SECONDS,
    });

    const authorize = new URL("https://github.com/login/oauth/authorize");

    authorize.searchParams.set("client_id", config.clientId);
    authorize.searchParams.set("redirect_uri", callbackUrl);
    authorize.searchParams.set("state", state);

    return c.redirect(authorize.toString());
  });

  app.get("/auth/callback", async (c) => {
    const stored = await getSignedCookie(c, config.sessionKey, STATE_COOKIE);
    deleteCookie(c, STATE_COOKIE, stateCookie);

    const [state, ...rest] = (stored || "").split(":");
    const next = safeNext(rest.join(":"));
    const code = c.req.query("code");

    if (c.req.query("error") || !state || state !== c.req.query("state") || !code)
      return c.text("sign-in failed, try again", 400);

    let user: GitHubUser;

    try {
      user = await config.signIn(code);
    } catch (error) {
      if (!(error instanceof SignInError)) throw error;

      log("sign-in failed", { error: error.message });
      return c.text("sign-in failed", 400);
    }

    if (!config.allowedUserIds.includes(user.id)) {
      log("sign-in denied", { login: user.login, id: user.id });
      return c.text("not allowed", 403);
    }

    await setSignedCookie(c, SESSION_COOKIE, `${user.id}:${Date.now() + SESSION_MS}`, config.sessionKey, {
      ...cookie,
      path: "/",
      maxAge: SESSION_MS / 1000,
    });

    log("signed in", { login: user.login, id: user.id });

    return c.redirect(next);
  });

  app.get("/auth/me", (c) => c.body(null, 204));
}
