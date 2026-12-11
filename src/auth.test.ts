import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { safeNext, useGitHubAuth, type AuthConfig } from "./auth.ts";
import { SignInError, type GitHubUser } from "./github/oauth.ts";

const ALLOWED: GitHubUser = { id: 42, login: "mike" };
const STRANGER: GitHubUser = { id: 7, login: "stranger" };

function setup(user: GitHubUser = ALLOWED) {
  const signIn = vi.fn(async (code: string) => {
    if (code === "bad") throw new SignInError("bad_verification_code");

    return user;
  });

  const config: AuthConfig = {
    clientId: "client-1",
    publicUrl: "https://factory.example.com",
    sessionKey: "session-key",
    allowedUserIds: [42],
    signIn,
  };

  const log = vi.fn();
  const app = new Hono();

  useGitHubAuth(app, config, log);
  app.get("/status", (c) => c.json([]));
  app.get("/runs/*", (c) => c.text("page"));

  return { app, signIn, log };
}

const cookieHeader = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");

/** Walks `/auth/login` then `/auth/callback`, returning the callback response. */
async function signIn(app: Hono, { next = "/runs/widgets/12", code = "good" } = {}) {
  const login = await app.request(`/auth/login?next=${encodeURIComponent(next)}`);
  const state = new URL(login.headers.get("location")!).searchParams.get("state");

  return app.request(`/auth/callback?code=${code}&state=${state}`, { headers: { cookie: cookieHeader(login) } });
}

afterEach(() => vi.useRealTimers());

describe("useGitHubAuth", () => {
  it("redirects a signed-out page load to sign-in and rejects a signed-out API call", async () => {
    const { app } = setup();

    const page = await app.request("/runs/widgets/12?tab=log", { headers: { accept: "text/html" } });
    expect(page.status).toBe(302);
    expect(page.headers.get("location")).toBe("/auth/login?next=%2Fruns%2Fwidgets%2F12%3Ftab%3Dlog");

    const api = await app.request("/status", { headers: { accept: "text/event-stream" } });
    expect(api.status).toBe(401);
  });

  it("sends the browser to GitHub with the callback URL and a state cookie", async () => {
    const { app } = setup();

    const login = await app.request("/auth/login?next=/runs/widgets/12");
    const location = new URL(login.headers.get("location")!);

    expect(location.origin + location.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(location.searchParams.get("client_id")).toBe("client-1");
    expect(location.searchParams.get("redirect_uri")).toBe("https://factory.example.com/auth/callback");
    expect(location.searchParams.get("state")).toMatch(/^[0-9a-f]{32}$/);
    expect(login.headers.get("set-cookie")).toMatch(/^mike_oauth=.*Path=\/auth.*HttpOnly; Secure; SameSite=Lax/);
  });

  it("rejects a callback whose state doesn't match without asking GitHub", async () => {
    const { app, signIn: exchange } = setup();
    const login = await app.request("/auth/login");

    const response = await app.request("/auth/callback?code=good&state=forged", {
      headers: { cookie: cookieHeader(login) },
    });

    expect(response.status).toBe(400);
    expect((await app.request("/auth/callback?code=good&state=")).status).toBe(400);
    expect(exchange).not.toHaveBeenCalled();
  });

  it("rejects a code GitHub won't exchange", async () => {
    const { app } = setup();

    const response = await signIn(app, { code: "bad" });

    expect(response.status).toBe(400);
    expect(response.headers.get("set-cookie")).not.toMatch(/mike_session/);
  });

  it("signs in an allowlisted user and lets the session through", async () => {
    const { app, log } = setup();

    const callback = await signIn(app);
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe("/runs/widgets/12");
    expect(log).toHaveBeenCalledWith("signed in", { login: "mike", id: 42 });

    const session = cookieHeader(callback)
      .split("; ")
      .find((cookie) => cookie.startsWith("mike_session="))!;
    const status = await app.request("/status", { headers: { cookie: session } });
    expect(status.status).toBe(200);
  });

  it("denies a user who isn't on the allowlist", async () => {
    const { app, log } = setup(STRANGER);

    const callback = await signIn(app);

    expect(callback.status).toBe(403);
    expect(callback.headers.get("set-cookie")).not.toMatch(/mike_session/);
    expect(log).toHaveBeenCalledWith("sign-in denied", { login: "stranger", id: 7 });
  });

  it.each(["https://evil.example", "//evil.example", "/\\evil.example", "/\t/evil.example", "/\n\\evil.example"])(
    "ignores an off-site next of %s",
    async (next) => {
      const { app } = setup();

      const callback = await signIn(app, { next });

      expect(callback.headers.get("location")).toBe("/");
    },
  );

  it("rejects a tampered or expired session", async () => {
    vi.useFakeTimers();
    const { app } = setup();

    const session = cookieHeader(await signIn(app))
      .split("; ")
      .find((cookie) => cookie.startsWith("mike_session="))!;

    const tampered = session.replace("mike_session=42", "mike_session=43");
    expect((await app.request("/status", { headers: { cookie: tampered } })).status).toBe(401);

    vi.advanceTimersByTime(7 * 24 * 60 * 60 * 1000 + 1);
    expect((await app.request("/status", { headers: { cookie: session } })).status).toBe(401);
  });
});

describe("safeNext", () => {
  it("keeps same-origin paths and never returns a protocol-relative one", () => {
    expect(safeNext("/runs/widgets/12?tab=log")).toBe("/runs/widgets/12?tab=log");
    expect(safeNext(undefined)).toBe("/");
    expect(safeNext("/.//evil.example")).toBe("/");
    expect(safeNext("/a/..\\/evil.example")).toBe("/");
  });
});
