<script setup lang="ts">
import {
  Ban,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleSlash,
  FileCode,
  LoaderCircle,
  ScanSearch,
} from "@lucide/vue";
import { type Component, computed } from "vue";
import type { AgentReview, ReviewFinding, RunStatus } from "../../../src/runStatus.ts";
import { formatCost, formatTime } from "../format.ts";
import { isIdle } from "../phase.ts";
import EmptyState from "./EmptyState.vue";
import ErrorBanner from "./ErrorBanner.vue";
import MarkdownText from "./MarkdownText.vue";
import OutboundLink from "./OutboundLink.vue";

const props = defineProps<{
  run: RunStatus;
  reviews: AgentReview[];
  error: string | null;
  loaded: boolean;
  now: number;
}>();

const newestFirst = computed(() => props.reviews.toReversed());

const STATUS: Record<AgentReview["status"], { label: string; icon: Component; hue: string }> = {
  running: { label: "Reviewing…", icon: LoaderCircle, hue: "text-run" },
  done: { label: "Reviewed", icon: CircleCheck, hue: "text-ok" },
  failed: { label: "Failed", icon: CircleAlert, hue: "text-bad" },
  aborted: { label: "Stopped", icon: Ban, hue: "text-halt" },
};

const SEVERITY: Record<ReviewFinding["severity"], string> = {
  major: "bg-bad/12 text-bad",
  minor: "bg-ink/8 text-muted",
};

const majorFirst = (findings: ReviewFinding[]) =>
  findings.toSorted((a, b) => Number(b.severity === "major") - Number(a.severity === "major"));

const outcome = (finding: ReviewFinding, review: AgentReview) => {
  if (finding.resolution?.outcome === "fixed") return { label: "Fixed", icon: CircleCheck, hue: "text-ok" };
  if (finding.resolution) return { label: "Declined", icon: CircleSlash, hue: "text-halt" };

  const waiting = review === props.reviews.at(-1) && !isIdle(props.run.phase);

  return { label: waiting ? "Not answered yet" : "No response", icon: CircleDashed, hue: "text-muted" };
};

const place = ({ path, line }: ReviewFinding) => (line === null ? path : `${path}:${line}`);

// The reviewed commit is only on GitHub once the run has pushed it.
const fileUrl = ({ path, line }: ReviewFinding, { headSha }: AgentReview) => {
  if (!path || !props.run.prUrl) return undefined;

  const repoUrl = props.run.issueUrl.replace(/\/issues\/\d+$/, "");
  const file = path.split("/").map(encodeURIComponent).join("/");

  return `${repoUrl}/blob/${headSha}/${file}${line === null ? "" : `#L${line}`}`;
};
</script>

<template>
  <section>
    <h2 class="sr-only">Agent review</h2>

    <ErrorBanner v-if="error && !reviews.length" class="my-4">Couldn't load the reviews: {{ error }}.</ErrorBanner>

    <EmptyState v-else-if="loaded && !reviews.length" :icon="ScanSearch">
      Not reviewed. A second agent reviews the change before its pull request opens. For a pull request that is already
      open, start your message with <code>--review</code>.
    </EmptyState>

    <ol v-else class="flex flex-col gap-10 pt-3">
      <li v-for="review in newestFirst" :key="review.id">
        <header class="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted">
          <h3 class="text-base font-semibold text-ink">Review {{ review.id }}</h3>
          <span
            class="flex items-center gap-1.5 font-medium"
            :class="STATUS[review.status].hue"
            :role="review.status === 'running' ? 'status' : undefined"
          >
            <component
              :is="STATUS[review.status].icon"
              class="size-3.5 flex-none"
              :class="review.status === 'running' && 'animate-spin motion-reduce:animate-none'"
              aria-hidden="true"
            />{{ STATUS[review.status].label }}
          </span>
          <time
            :datetime="review.finishedAt ?? review.startedAt"
            :title="new Date(review.finishedAt ?? review.startedAt).toLocaleString()"
            >{{ formatTime(review.finishedAt ?? review.startedAt, now) }}</time
          >
          <span class="wrap-anywhere">{{ review.model }}</span>
          <span v-if="review.finishedAt" class="tabular-nums">{{ formatCost(review.costUsd) }}</span>
          <code class="text-xs" title="Reviewed commit">{{ review.headSha.slice(0, 7) }}</code>
        </header>

        <p v-if="review.status === 'running'" class="mt-3 text-muted">
          A second agent is reading the change. Its findings appear here when it is done.
        </p>
        <p v-else-if="review.status === 'failed'" class="mt-3 max-w-prose wrap-anywhere">
          There is no review of this change: {{ review.error }}. A failed review doesn't hold up the pull request.
        </p>
        <p v-else-if="review.status === 'aborted'" class="mt-3 text-muted">The run was stopped during this review.</p>

        <MarkdownText v-if="review.summary" :text="review.summary" class="mt-3 max-w-prose leading-relaxed" />

        <p v-if="review.status === 'done' && !review.findings.length" class="mt-3 text-sm text-muted">No findings.</p>

        <p v-if="review.status === 'done' && review.error" class="mt-3 max-w-prose wrap-anywhere">
          The agent couldn't finish answering these findings: {{ review.error }}. The pull request gets the reviewed
          commit instead.
        </p>

        <ul v-if="review.findings.length" class="mt-5 flex flex-col gap-4">
          <li
            v-for="finding in majorFirst(review.findings)"
            :key="finding.id"
            class="overflow-hidden rounded-lg border border-line bg-surface"
          >
            <div class="px-4 py-3.5">
              <div class="flex items-start gap-2.5">
                <span
                  class="mt-0.5 flex-none rounded-sm px-1.5 py-0.5 text-xs font-medium"
                  :class="SEVERITY[finding.severity]"
                  >{{ finding.severity }}</span
                >
                <h4 class="min-w-0 font-semibold wrap-anywhere">{{ finding.title }}</h4>
              </div>

              <p v-if="finding.path" class="mt-1.5 font-mono text-xs text-muted wrap-anywhere">
                <OutboundLink
                  v-if="fileUrl(finding, review)"
                  :href="fileUrl(finding, review)!"
                  :icon="FileCode"
                  class="text-muted hover:text-ink"
                  >{{ place(finding) }}</OutboundLink
                >
                <span v-else class="inline-flex items-center gap-1.5"
                  ><FileCode class="size-3.5 flex-none" aria-hidden="true" />{{ place(finding) }}</span
                >
              </p>

              <MarkdownText :text="finding.body" class="mt-2.5 max-w-prose text-sm leading-relaxed" />
            </div>

            <div class="border-t border-line bg-ink/2 px-4 py-2.5 text-sm">
              <p class="flex items-center gap-1.5 font-medium" :class="outcome(finding, review).hue">
                <component :is="outcome(finding, review).icon" class="size-3.5 flex-none" aria-hidden="true" />{{
                  outcome(finding, review).label
                }}
              </p>
              <MarkdownText
                v-if="finding.resolution"
                :text="finding.resolution.note"
                class="mt-1 max-w-prose leading-relaxed"
              />
            </div>
          </li>
        </ul>
      </li>
    </ol>
  </section>
</template>
