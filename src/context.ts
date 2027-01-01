import { buildOctokit } from "./lib/github.js";
import { Operations } from "./lib/operations.js";
import { openState } from "./lib/state.js";
import type { ToolContext } from "./tools/types.js";

/** Share a single authenticated client per session, creating it on demand. */
export function makeContext(): ToolContext {
  const db = openState();
  let client: ToolContext["octokit"] | undefined;
  return {
    db,
    operations: new Operations(db),
    get octokit() {
      return (client ??= buildOctokit());
    },
  };
}
