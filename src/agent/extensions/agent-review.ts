import { arr, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { AgentReviews, runOf } from "../docs.ts";
import { text } from "./text.ts";

const MAX_FINDINGS = 20;
const MAX_TITLE_CHARS = 200;
const MAX_TEXT_CHARS = 2_000;
const MAX_PATH_CHARS = 500;

/** Selected only on a reviewer's conversation; see `createAgentRegistry`. */
export const SubmitReview = defineExtension({
  name: "submit-review",
  tools: [
    defineTool({
      name: "submit_review",
      description: "Submit your finished review. Call it exactly once, as your last step: it ends the session.",
      parameters: obj({
        summary: str({
          minLength: 1,
          maxLength: MAX_TEXT_CHARS,
          description: "Markdown verdict on the change in two or three sentences.",
        }),
        findings: arr(
          obj({
            severity: oneOf(["major", "minor"], {
              description: "`major` when it should not be merged like this, `minor` when it is worth improving.",
            }),
            title: str({ minLength: 1, maxLength: MAX_TITLE_CHARS, description: "The problem in one sentence." }),
            body: str({
              minLength: 1,
              maxLength: MAX_TEXT_CHARS,
              description: "Markdown: when it goes wrong, why, and what would fix it.",
            }),
            path: opt(str({ maxLength: MAX_PATH_CHARS, description: "File path relative to the repository root." })),
            line: opt(int({ minimum: 1, description: "Line in the changed file." })),
          }),
          { maxItems: MAX_FINDINGS, description: "Empty when you found no problems." },
        ),
      }),
      replay: "safe",
      execute: async (args, api, context) => {
        const { isReviewer, issueConversation, state } = await runOf(api, api.conversationId, context);
        if (!isReviewer) throw new Error("This conversation is not a review.");

        const root = `${state?.worktreePath}/`;

        await api.commit(async (tx) => {
          const { items } = await tx.doc(AgentReviews, issueConversation);
          const review = items.find((item) => item.conversationId === api.conversationId && item.status === "running");
          if (!review) throw new Error("This review has already ended.");

          review.summary = args.summary.trim();
          review.findings = args.findings.map(({ severity, title, body, path, line }, index) => ({
            id: `${review.id}.${index + 1}`,
            severity,
            title: title.trim(),
            body: body.trim(),
            path: (path?.startsWith(root) ? path.slice(root.length) : path) || null,
            line: line ?? null,
            resolution: null,
          }));
        }, context);

        return { output: text("Submitted."), control: { terminate: true } };
      },
    }),
  ],
});

export const RespondToFinding = defineExtension({
  name: "respond-to-finding",
  tools: [
    defineTool({
      name: "respond_to_finding",
      description:
        "Record what you did about one finding of the agent review: fixed it, or declined it with the reason. Call again to replace the answer.",
      parameters: obj({
        id: str({ description: "Id of the finding, e.g. `2.1`." }),
        outcome: oneOf(["fixed", "declined"]),
        note: str({
          minLength: 1,
          maxLength: MAX_TEXT_CHARS,
          description: "What you changed, or why you declined the finding. The repository owner reads it.",
        }),
      }),
      replay: "safe",
      execute: async (args, api, context) => {
        const found = await api.commit(async (tx) => {
          const { items } = await tx.doc(AgentReviews, api.conversationId);
          const finding = items.flatMap(({ findings }) => findings).find(({ id }) => id === args.id);
          if (finding) finding.resolution = { outcome: args.outcome, note: args.note.trim() };

          return finding !== undefined;
        }, context);

        if (!found)
          return {
            output: text(`Rejected: there is no finding ${args.id}; use an id from the review.`),
            isError: true,
          };

        return { output: text("Saved.") };
      },
    }),
  ],
});
