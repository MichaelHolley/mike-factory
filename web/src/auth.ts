/** Sends the browser to GitHub sign-in when the session has ended; a server that's down or restarting is left alone. */
export async function redirectIfSignedOut() {
  const response = await fetch("/auth/me").catch(() => undefined);
  if (response?.status !== 401) return;

  location.assign(`/auth/login?next=${encodeURIComponent(location.pathname + location.search)}`);
}
