export const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

type HttpError = {
  status?: unknown;
  request?: { method?: string; url?: string };
  response?: { headers?: Record<string, string | undefined> };
};

/** Which GitHub request failed, for an Octokit error, so a bare "Service Unavailable" in the log names its call. */
export const requestOf = (error: unknown) => {
  const { status, request, response } = (error ?? {}) as HttpError;
  if (typeof status !== "number" || !request?.url) return {};

  return {
    status,
    request: `${request.method} ${request.url}`,
    githubRequestId: response?.headers?.["x-github-request-id"],
  };
};
