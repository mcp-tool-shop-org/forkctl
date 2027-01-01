import { z } from "zod";
import { RepoRefSchema } from "./common.js";

export const ListForksInputSchema = z.strictObject({
  /** Filter to forks of a specific source repo. Omit to list all of the authenticated user's forks. */
  source: RepoRefSchema.optional().describe("Original upstream repository in owner/repo form."),
  /** Cap returned entries. Default 100. */
  limit: z.number().int().min(1).max(1000).default(100).describe("Maximum number of results to process."),
});
export type ListForksInput = z.infer<typeof ListForksInputSchema>;

export const FleetHealthInputSchema = z.strictObject({
  /** Explicit list of forks to check. Omit to scan all of the authenticated user's forks. */
  forks: z.array(RepoRefSchema).max(100).optional().describe("List of forks in owner/repo form."),
  limit: z.number().int().min(1).max(100).default(25).describe("Maximum number of results to process."),
});
export type FleetHealthInput = z.infer<typeof FleetHealthInputSchema>;

export const BatchSyncInputSchema = z.strictObject({
  forks: z.array(RepoRefSchema).min(1).max(50).describe("List of forks in owner/repo form."),
  /** Branch override applied to every fork. Omit to use each fork's default branch. */
  branch: z.string().min(1).max(100).optional().describe("Branch name to use for this operation."),
  /** Stop the batch after this many failures. Default 3. */
  failFastAfter: z.number().int().min(1).max(50).default(3).describe("Stop after this many consecutive sync failures."),
});
export type BatchSyncInput = z.infer<typeof BatchSyncInputSchema>;
