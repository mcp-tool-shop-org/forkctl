import { z } from "zod";
import { ProfileIdSchema, RepoRefSchema } from "./common.js";

export const BootstrapInputSchema = z.strictObject({
  destination: RepoRefSchema.describe("Destination repository in owner/repo form."),
  /** Optional source/upstream for profiles that wire upstream remotes. */
  source: RepoRefSchema.optional().describe("Original upstream repository in owner/repo form."),
  profile: ProfileIdSchema.describe("Bootstrap profile for the adopted repository."),
  /** When false, only advisory output is produced. Default: true. */
  apply: z.boolean().default(true).describe("Set false for a preview without repository writes."),
});
export type BootstrapInput = z.infer<typeof BootstrapInputSchema>;

export const ConfigureUpstreamInputSchema = z.strictObject({
  destination: RepoRefSchema.describe("Destination repository in owner/repo form."),
  source: RepoRefSchema.describe("Original upstream repository in owner/repo form."),
  /** Default branch name on the upstream. Default: 'main'. */
  branch: z.string().min(1).max(100).default("main").describe("Upstream branch to track."),
  /** When true, install the sync-upstream workflow file. Default: true. */
  installWorkflow: z.boolean().default(true).describe("Install the upstream sync workflow in the destination."),
});
export type ConfigureUpstreamInput = z.infer<typeof ConfigureUpstreamInputSchema>;

export const ScanDriftInputSchema = z.strictObject({
  destination: RepoRefSchema.describe("Destination repository in owner/repo form."),
  /** Original source/template — improves stale-reference detection. */
  source: RepoRefSchema.optional().describe("Original upstream repository in owner/repo form."),
});
export type ScanDriftInput = z.infer<typeof ScanDriftInputSchema>;

export const EmitHandoffInputSchema = z.strictObject({
  destination: RepoRefSchema.describe("Destination repository in owner/repo form."),
  source: RepoRefSchema.optional().describe("Original upstream repository in owner/repo form."),
  profile: ProfileIdSchema.optional().describe("Bootstrap profile for the adopted repository."),
  /** Optional drift findings to include in the caveats section. */
  driftFindings: z
    .array(
      z.strictObject({
        code: z.string().describe("Drift finding code."),
        severity: z.enum(["high", "medium", "low"]).describe("Impact level of this finding."),
        message: z.string().describe("Explanation of the finding."),
        path: z.string().optional().describe("Affected repository-relative path."),
      }),
    )
    .optional().describe("Include findings from scan_drift in the handoff."),
});
export type EmitHandoffInput = z.infer<typeof EmitHandoffInputSchema>;
