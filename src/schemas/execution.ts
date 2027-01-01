import { z } from "zod";
import { RepoRefSchema } from "./common.js";

export const PreflightPolicyInputSchema = z.strictObject({
  repo: RepoRefSchema.describe("Source repository in owner/repo form."),
});
export type PreflightPolicyInput = z.infer<typeof PreflightPolicyInputSchema>;

export const CreateForkInputSchema = z.strictObject({
  source: RepoRefSchema.describe("Original upstream repository in owner/repo form."),
  /** Destination organization. Omit to fork into the authenticated user's account. */
  destinationOrg: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[A-Za-z0-9._-]+$/)
    .optional().describe("Organization to own the fork. Omit for your own account."),
  /** Override fork name. Defaults to the source repo name. */
  name: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[A-Za-z0-9._-]+$/)
    .optional().describe("Name of the new repository."),
  /** Fork only the default branch (faster for big repos). */
  defaultBranchOnly: z.boolean().default(false).describe("Copy only the default branch into the fork."),
});
export type CreateForkInput = z.infer<typeof CreateForkInputSchema>;

export const CreateFromTemplateInputSchema = z.strictObject({
  template: RepoRefSchema.describe("Template repository in owner/repo form."),
  /** Owner (user or org) for the new repo. */
  owner: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[A-Za-z0-9._-]+$/).describe("User or organization to own the new repository."),
  name: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[A-Za-z0-9._-]+$/).describe("Name of the new repository."),
  description: z.string().max(350).optional().describe("Description for the new repository."),
  private: z.boolean().default(false).describe("Create a private repository."),
  includeAllBranches: z.boolean().default(false).describe("Copy all branches from the template."),
});
export type CreateFromTemplateInput = z.infer<typeof CreateFromTemplateInputSchema>;

export const CheckOperationInputSchema = z.strictObject({
  operationId: z.string().min(1).describe("Operation ID returned when the operation started."),
});
export type CheckOperationInput = z.infer<typeof CheckOperationInputSchema>;
