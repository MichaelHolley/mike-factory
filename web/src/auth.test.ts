import { afterEach, expect, it, vi } from "vitest";
import { holdRedirect, redirectIfSignedOut } from "./auth.ts";

afterEach(() => vi.unstubAllGlobals());

it("redirects once when signed out, but not while a message is unsent", async () => {
  const assign = vi.fn();
  const fetch = vi.fn(async () => new Response(null, { status: 502 }));

  vi.stubGlobal("location", { pathname: "/runs/widgets/12", search: "?tab=log", assign });
  vi.stubGlobal("fetch", fetch);

  await redirectIfSignedOut();
  expect(assign).not.toHaveBeenCalled();

  fetch.mockImplementation(async () => new Response(null, { status: 401 }));
  holdRedirect(true);
  await redirectIfSignedOut();
  expect(assign).not.toHaveBeenCalled();

  holdRedirect(false);
  await Promise.all([redirectIfSignedOut(), redirectIfSignedOut()]);
  await redirectIfSignedOut();

  expect(assign.mock.calls).toEqual([["/auth/login?next=%2Fruns%2Fwidgets%2F12%3Ftab%3Dlog"]]);
});
