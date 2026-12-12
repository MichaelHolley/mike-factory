export interface GitHubUser {
  id: number;
  login: string;
}

export class SignInError extends Error {
  constructor(reason: string) {
    super(`GitHub sign-in failed: ${reason}`);
    this.name = "SignInError";
  }
}

/** Trades an OAuth callback `code` for the GitHub user who signed in; the access token is discarded. */
export function createGitHubSignIn(options: { clientId: string; clientSecret: string; redirectUri: string }) {
  return async (code: string): Promise<GitHubUser> => {
    const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: options.clientId,
        client_secret: options.clientSecret,
        code,
        redirect_uri: options.redirectUri,
      }),
    });

    if (!tokenResponse.ok) throw new SignInError(`token exchange returned HTTP ${tokenResponse.status}`);

    const token = (await tokenResponse.json()) as { access_token?: string; error?: string };
    if (!token.access_token) throw new SignInError(token.error ?? "no access token");

    const userResponse = await fetch("https://api.github.com/user", {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token.access_token}`,
        "User-Agent": "mike-factory",
      },
    });

    if (!userResponse.ok) throw new SignInError(`user lookup returned HTTP ${userResponse.status}`);

    const { id, login } = (await userResponse.json()) as GitHubUser;

    return { id, login };
  };
}
