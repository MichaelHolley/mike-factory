export const runUrl = (publicUrl: string | undefined, repo: string, issue: number) =>
  publicUrl ? `${publicUrl}/runs/${repo}/${issue}` : undefined;

/** The run page's **Agent review** tab. */
export const reviewUrl = (...run: Parameters<typeof runUrl>) => {
  const url = runUrl(...run);

  return url && `${url}/review`;
};
