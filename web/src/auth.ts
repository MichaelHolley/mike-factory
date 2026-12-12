let held = false;
let redirected = false;

/** Keeps the browser on the page while there's an unsent message, which leaving would drop. */
export function holdRedirect(hold: boolean) {
  held = hold;
}

/** Sends the browser to GitHub sign-in when the session has ended; a server that's down or restarting is left alone. */
export async function redirectIfSignedOut() {
  const response = await fetch("/auth/me").catch(() => undefined);

  // Streams retry while the sign-in page loads, and another redirect would restart it.
  if (response?.status !== 401 || held || redirected) return;

  redirected = true;
  location.assign(`/auth/login?next=${encodeURIComponent(location.pathname + location.search)}`);
}
