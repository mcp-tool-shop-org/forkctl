import { z } from "zod";
import { RepoRefSchema } from "./common.js";

export const SyncInputSchema = z.strictObject({
  fork: RepoRefSchema.describe("Fork to inspect or sync in owner/repo form."),
  /** Branch to sync. Defaults to the fork's default branch. */
  branch: z.string().min(1).max(100).optional().describe("Target branch on the fork. Defaults to its default branch."),
});
export type SyncInput = z.infer<typeof SyncInputSchema>;

export const DiagnoseDivergenceInputSchema = z.strictObject({
  fork: RepoRefSchema.describe("Fork to inspect or sync in owner/repo form."),
  branch: z.string().min(1).max(100).optional().describe("Target branch on the fork. Defaults to its default branch."),
});
export type DiagnoseDivergenceInput = z.infer<typeof DiagnoseDivergenceInputSchema>;

export const ProposeSyncPrInputSchema = z.strictObject({
  fork: RepoRefSchema.describe("Fork to inspect or sync in owner/repo form."),
  branch: z.string().min(1).max(100).optional().describe("Target branch on the fork. Defaults to its default branch."),
  syncBranch: z.string().min(1).max(100).default("forkctl/sync-from-upstream").describe("Topic branch for the upstream sync pull request."),
  prTitle: z.string().min(1).max(120).default("forkctl: sync from upstream").describe("Title of the upstream sync pull request."),
});
export type ProposeSyncPrInput = z.infer<typeof ProposeSyncPrInputSchema>;
