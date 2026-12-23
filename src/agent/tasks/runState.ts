import type { Context } from "@earendil-works/chord/context";
import { UsageDoc } from "@earendil-works/pi-durable";
import {
  type AgentReviewItem,
  AgentReviews,
  IssueNotes,
  type IssueStateValue,
  type Note,
  type RunSettings,
} from "../docs.ts";
import { totalCostUsd } from "../extensions/guards.ts";
import { PipelineFailure, type Rt } from "./types.ts";

export const settingsOf = (state: IssueStateValue | undefined): RunSettings => {
  if (!state?.settings) throw new PipelineFailure("the run has no repo settings; start it again");

  return state.settings;
};

export const envOf = async (rt: Rt, context: Context) => {
  const env = await rt.env(context);
  if (!env) throw new Error("no execution environment for the issue conversation");

  return env;
};

export const pendingNotes = (notes: { items: readonly Note[] } | undefined) =>
  notes?.items.filter((note) => !note.deliveredAt) ?? [];

export const hasPendingNotes = async (rt: Rt, context: Context) =>
  pendingNotes(await rt.snapshot(IssueNotes, rt.conversationId, context)).length > 0;

/** Whether the owner wrote the note on the PR; the run page's note ids are UUIDs. */
export const isFromGitHub = ({ id }: Note) => id.startsWith("pr-comment-") || id.startsWith("review-");

export const spentCostUsd = async (rt: Rt, context: Context, conversationId = rt.conversationId) =>
  totalCostUsd(await rt.snapshot(UsageDoc, conversationId, context));

export const reviewsOf = async (rt: Rt, context: Context) =>
  (await rt.snapshot(AgentReviews, rt.conversationId, context))?.items ?? [];

export const reviewCostUsd = (reviews: readonly AgentReviewItem[]) =>
  reviews.reduce((sum, { costUsd }) => sum + costUsd, 0);

/** What the issue cost so far, its agent reviews included; budgets count only `spentCostUsd`. */
export const shownCostUsd = async (rt: Rt, context: Context) =>
  (await spentCostUsd(rt, context)) + reviewCostUsd(await reviewsOf(rt, context));
