import { z } from "zod";
import { GoalSchema, RepoRefSchema } from "./common.js";

export const AssessInputSchema = z.strictObject({
  repo: RepoRefSchema.describe("Source repository in owner/repo form."),
  goal: GoalSchema.optional().describe("Optional context. The readiness score is independent of the goal."),
});

export type AssessInput = z.infer<typeof AssessInputSchema>;

export const ChoosePathInputSchema = z.strictObject({
  repo: RepoRefSchema.describe("Source repository in owner/repo form."),
  goal: GoalSchema.describe("Adoption goal for choosing a duplication strategy."),
});
export type ChoosePathInput = z.infer<typeof ChoosePathInputSchema>;

export const MakeForkableInputSchema = z.strictObject({
  repo: RepoRefSchema.describe("Source repository in owner/repo form."),
  mode: z.enum(["plan", "pr"]).default("plan").describe("Choose a patch plan or open a pull request."),
  branch: z.string().min(1).max(100).default("forkctl/adoption-fixes").describe("Topic branch for a make-forkable pull request."),
});
export type MakeForkableInput = z.infer<typeof MakeForkableInputSchema>;
