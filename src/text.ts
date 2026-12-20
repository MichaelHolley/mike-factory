/** The last `max` characters of `value`, marked with `...` when cut. */
export const tail = (value: string, max: number) => (value.length > max ? `...${value.slice(-max)}` : value);

/** A Markdown code block whose fence is longer than any backtick run inside `value`. */
export const codeBlock = (value: string) => {
  const longestRun = Math.max(0, ...(value.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));

  return `${fence}\n${value}\n${fence}`;
};
