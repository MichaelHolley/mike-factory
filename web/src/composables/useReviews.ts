import type { AgentReview } from "../../../src/runStatus.ts";
import { useLiveList } from "./useLiveList.ts";

export function useReviews(repo: () => string, issue: () => number) {
  const {
    data: reviews,
    error,
    loaded,
  } = useLiveList<AgentReview>(() => `/status/${encodeURIComponent(repo())}/${issue()}/reviews/stream`);

  return { reviews, error, loaded };
}
