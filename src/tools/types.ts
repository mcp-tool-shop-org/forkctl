import type { Octokit } from "@octokit/rest";
import type { ZodType } from "zod";
import type { ToolResult } from "../lib/result.js";
import type { Operations } from "../lib/operations.js";
import type { Database as DatabaseT } from "better-sqlite3";

/**
 * Context passed into every tool handler.
 *
 * Tools are pure consumers of this context — they never read process.env or
 * touch global state. This keeps tools trivially mockable in tests.
 */
export interface ToolContext {
  octokit: Octokit;
  db: DatabaseT;
  operations: Operations;
  /** Optional clock injection for tests. Defaults to Date.now. */
  now?: () => number;
}

/**
 * MCP tool behavior hints (a.k.a. `annotations` on the wire).
 *
 * All four booleans are REQUIRED on every descriptor — there are no implicit
 * defaults. Making them non-optional means the type checker refuses to compile
 * a tool that forgets one, which is what guarantees `tools/list` advertises all
 * four hints on 100% of registered tools.
 *
 * Semantics follow the MCP spec (modelcontextprotocol ToolAnnotations):
 *
 * - `readOnlyHint`    — the handler modifies NOTHING: no subprocess, no file /
 *                       receipt / log write, no local DB-state write. Remote
 *                       GitHub *reads* (GET) are still read-only. Any handler
 *                       that invokes git/gh/a subprocess, writes files, or
 *                       mutates the operations/audit store sets this `false`.
 * - `destructiveHint` — meaningful only when `readOnlyHint` is false. `true`
 *                       when the handler may overwrite/discard existing state
 *                       (e.g. `git reset --hard`, in-place file rewrites);
 *                       `false` when every write is additive (new branch, new
 *                       file, new PR, convergent setting).
 * - `idempotentHint`  — meaningful only when `readOnlyHint` is false. `true`
 *                       when repeating the call with the same arguments causes
 *                       no additional effect on the environment.
 * - `openWorldHint`   — `true` when the handler reaches an external system
 *                       (the GitHub API / network); `false` for purely local
 *                       work (in-memory compute, local SQLite, local git/fs).
 */
export interface ToolHints {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

/**
 * Stable descriptor consumed by both the MCP server registration and the CLI dispatcher.
 *
 * - `name` is the wire-level tool name (snake_case, prefixed with `forkctl_`)
 * - `inputSchema` is the Zod schema; runtime-validated on every call
 * - `annotations` are the four required MCP behavior hints (see `ToolHints`)
 * - `handler` returns a `ToolResult<TOutput>` — never throws to its caller
 */
export interface ToolDescriptor<TInput, TOutput> {
  name: string;
  description: string;
  /** Schema may apply defaults — output type is `TInput` (post-default), wire input may be wider. */
  inputSchema: ZodType<TInput, unknown>;
  /** MCP behavior hints; all four booleans are required (no defaults). */
  annotations: ToolHints;
  handler: (input: TInput, ctx: ToolContext) => Promise<ToolResult<TOutput>>;
}
