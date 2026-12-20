import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const origin = "https://factory.example.com";
const source = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");

type FetchEvent = { request: Request; respondWith: (response: Promise<Response>) => void };

function worker() {
  let onFetch!: (event: FetchEvent) => void;
  const network = vi.fn<typeof fetch>();

  // Execute the shipped worker, without providing any cache storage.
  runInNewContext(source, {
    URL,
    Response,
    fetch: network,
    self: {
      location: new URL(origin),
      addEventListener: (_type: string, handler: typeof onFetch) => {
        onFetch = handler;
      },
    },
  });

  const dispatch = (request: Request) => {
    let response: Promise<Response> | undefined;
    onFetch({ request, respondWith: (value) => (response = value) });

    return response;
  };

  return { network, dispatch };
}

function navigation(path: string, method = "GET"): Request {
  const request = new Request(new URL(path, origin), { method });

  // Node's Request constructor doesn't allow the browser-only "navigate" mode.
  return Object.defineProperty(request, "mode", { value: "navigate" });
}

describe("PWA service worker", () => {
  it("uses live navigation responses, leaving HTTP and sign-in failures intact", async () => {
    const { network, dispatch } = worker();

    for (const status of [200, 401, 403, 500]) {
      const response = new Response("server response", { status });
      const request = navigation("/runs/widgets/12?tab=log");
      network.mockResolvedValueOnce(response);

      expect(await dispatch(request)).toBe(response);
      expect(network).toHaveBeenLastCalledWith(request);
    }
  });

  it("explains a network failure and lets the user retry the same page without saving run data", async () => {
    const { network, dispatch } = worker();
    network.mockRejectedValue(new TypeError("Failed to fetch"));

    const response = await dispatch(navigation("/runs/widgets/12"));

    expect(response?.status).toBe(503);
    expect(response?.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(response?.headers.get("Cache-Control")).toBe("no-store");
    expect(await response?.text()).toContain('<a href="">Try again</a>');
  });

  it("leaves assets, APIs, streams, authentication, external origins and writes to the browser", () => {
    const { network, dispatch } = worker();
    const requests = [
      new Request(`${origin}/assets/app.js`),
      new Request(`${origin}/status`),
      new Request(`${origin}/status/stream`),
      navigation("/status/widgets/12/conversation"),
      navigation("/auth/login?next=/"),
      navigation("/auth/callback?code=secret&state=state"),
      navigation("/webhooks/github"),
      navigation("https://github.com/login/oauth/authorize"),
      navigation("/", "POST"),
    ];

    for (const request of requests) expect(dispatch(request)).toBeUndefined();

    expect(network).not.toHaveBeenCalled();
  });
});
