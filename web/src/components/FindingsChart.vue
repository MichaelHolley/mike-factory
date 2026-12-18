<script setup lang="ts">
import { barX, defineChart, stack } from "@tanstack/charts";
import { scaleBand } from "@tanstack/charts/scales/band";
import { scaleLinear } from "@tanstack/charts/scales/linear";
import { scaleOrdinal } from "@tanstack/charts/scales/ordinal";
import { tooltip } from "@tanstack/charts/tooltip";
import { Chart } from "@tanstack/charts/vue";
import { computed } from "vue";
import { FINDING_OUTCOMES, findingLook, formatShare, SEVERITIES, type Metrics } from "../metrics.ts";

const props = defineProps<{ findings: Metrics["reviews"]["findings"] }>();

const ROW_PX = 44;
const SEVERITY_LABELS = { major: "Major", minor: "Minor" } as const;

const color = scaleOrdinal<string, string>()
  .domain(FINDING_OUTCOMES)
  .range(FINDING_OUTCOMES.map((outcome) => findingLook(outcome).paint));

const sum = (entries: Metrics["reviews"]["findings"]) => entries.reduce((total, entry) => total + entry.count, 0);

const shownSeverities = computed(() =>
  SEVERITIES.filter((severity) => props.findings.some((entry) => entry.severity === severity && entry.count > 0)),
);

const labelOf = (severity: (typeof SEVERITIES)[number]) =>
  `${SEVERITY_LABELS[severity]} (${sum(props.findings.filter((entry) => entry.severity === severity))})`;

const totals = computed(() =>
  FINDING_OUTCOMES.map((outcome) => ({
    outcome,
    count: sum(props.findings.filter((entry) => entry.outcome === outcome)),
  })).filter((total) => total.count > 0),
);

const definition = computed(() => {
  const rows = props.findings
    .filter((entry) => shownSeverities.value.includes(entry.severity))
    .map((entry) => ({
      ...entry,
      label: labelOf(entry.severity),
      share: entry.count / sum(props.findings.filter((other) => other.severity === entry.severity)),
    }));

  return defineChart({
    marks: [
      barX(rows, {
        x: "count",
        y: "label",
        color: "outcome",
        key: (row) => `${row.severity}:${row.outcome}`,
        layout: stack({ order: [...FINDING_OUTCOMES], offset: "normalize" }),
      }),
    ],
    scales: {
      x: {
        scale: scaleLinear,
        grid: true,
        axis: { ticks: { format: (value: number) => formatShare(value) } },
      },
      y: {
        scale: () => scaleBand<string>().domain(shownSeverities.value.map(labelOf)).padding(0.35),
        axis: { ticks: { size: 0 } },
      },
    },
    color: { scale: color },
    tooltip: {
      use: tooltip,
      format: ({ datum }) =>
        `${SEVERITY_LABELS[datum.severity]}, ${findingLook(datum.outcome).label.toLowerCase()}: ${datum.count} (${formatShare(datum.share)})`,
    },
  });
});
</script>

<template>
  <div>
    <Chart
      :definition
      aria-label="Share of review findings fixed, declined or not answered, by severity"
      :height="ROW_PX * shownSeverities.length + 40"
    />
    <ul class="mt-4 flex flex-wrap gap-x-5 gap-y-1.5 text-sm">
      <li v-for="total in totals" :key="total.outcome" class="flex items-center gap-1.5">
        <span class="size-3 rounded-xs" :style="{ background: findingLook(total.outcome).paint }" aria-hidden="true" />
        {{ findingLook(total.outcome).label }}
        <span class="font-medium text-muted tabular-nums">{{ total.count }}</span>
      </li>
    </ul>
  </div>
</template>
