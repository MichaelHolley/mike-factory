<script setup lang="ts">
import { MessagesSquare, ScanSearch } from "@lucide/vue";
import { Tabs, TabsList, TabsPanel, TabsTab, TabsTabIcon } from "@ui-sdk/vue/tabs";
import { computed } from "vue";
import { useRoute, useRouter } from "vue-router";
import type { RunStatus } from "../../../src/runStatus.ts";
import { useReviews } from "../composables/useReviews.ts";
import AgentReviews from "./AgentReviews.vue";
import ConversationLog from "./ConversationLog.vue";
import MessageComposer from "./MessageComposer.vue";

const props = defineProps<{ run: RunStatus; now: number }>();

const route = useRoute();
const router = useRouter();

const { reviews, error, loaded } = useReviews(
  () => props.run.repo,
  () => props.run.issue,
);

const findings = computed(() => reviews.value.reduce((sum, review) => sum + review.findings.length, 0));

const tab = computed({
  get: () => (route.params.tab === "review" ? "review" : "conversation"),
  set: (value) => void router.replace({ params: { ...route.params, tab: value === "review" ? "review" : "" } }),
});
</script>

<template>
  <Tabs v-model:value="tab">
    <TabsList aria-label="Run">
      <TabsTab value="conversation">
        <TabsTabIcon><MessagesSquare class="size-4" /></TabsTabIcon>Conversation
      </TabsTab>
      <TabsTab value="review">
        <TabsTabIcon><ScanSearch class="size-4" /></TabsTabIcon>Agent review
        <span v-if="findings" class="rounded-full bg-ink/8 px-1.5 text-xs text-muted tabular-nums"
          >{{ findings }}<span class="sr-only"> {{ findings === 1 ? "finding" : "findings" }}</span></span
        >
      </TabsTab>
    </TabsList>

    <!-- Kept mounted so switching tabs doesn't lose a message being written. -->
    <TabsPanel value="conversation" keep-mounted class="text-base">
      <ConversationLog :repo="run.repo" :issue="String(run.issue)" />
      <MessageComposer :repo="run.repo" :issue="String(run.issue)" :phase="run.phase" />
    </TabsPanel>

    <TabsPanel value="review" class="text-base">
      <AgentReviews :run :reviews :error :loaded :now />
    </TabsPanel>
  </Tabs>
</template>
