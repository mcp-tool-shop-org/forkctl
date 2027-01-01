import { z } from "zod";

export const ReceiptInputSchema = z.strictObject({
  operationId: z.string().min(1).describe("Operation ID returned when the operation started."),
});
export type ReceiptInput = z.infer<typeof ReceiptInputSchema>;

export const AuditLogInputSchema = z.strictObject({
  tool: z.string().min(1).max(100).optional().describe("Filter by the full forkctl tool name."),
  operationId: z.string().min(1).optional().describe("Operation ID returned when the operation started."),
  ok: z.boolean().optional().describe("Filter by operation success or failure."),
  sinceMs: z.number().int().min(0).optional().describe("Earliest audit timestamp in milliseconds since the Unix epoch."),
  limit: z.number().int().min(1).max(1000).default(50).describe("Maximum number of results to process."),
});
export type AuditLogInput = z.infer<typeof AuditLogInputSchema>;
