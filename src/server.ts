#!/usr/bin/env node
import { toolInputJsonSchema } from "./tools/json-schema.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { dispatch } from "./dispatch.js";
import { makeContext } from "./context.js";
import { findTool, TOOLS } from "./tools/registry.js";
import { VERSION } from "./index.js";

/**
 * MCP stdio server. Exposes all 22 forkctl tools, each with its four MCP
 * behavior hints (readOnly/destructive/idempotent/openWorld).
 *
 * Launched by an MCP client (e.g. Claude Code) via:
 *   command: npx
 *   args: ["-y", "@mcptoolshop/forkctl", "mcp"]
 */
async function main(): Promise<void> {
  const server = new Server(
    { name: "forkctl", version: VERSION },
    { capabilities: { tools: {} } },
  );

  const ctx = makeContext();
  server.onclose = () => ctx.db.close();

  // Advertise every tool with all four MCP behavior hints. `annotations` is
  // emitted verbatim from each descriptor, so `tools/list` exposes the
  // readOnly/destructive/idempotent/openWorld hints for 100% of tools.
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: toolInputJsonSchema(t.inputSchema) as Record<
        string,
        unknown
      >,
      annotations: t.annotations,
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const tool = findTool(req.params.name);
    if (!tool) {
      return {
        isError: true,
        content: [{ type: "text" as const, text: `Unknown tool: ${req.params.name}` }],
      };
    }
    const result = await dispatch(tool, req.params.arguments ?? {}, ctx);
    if (!result.ok) {
      return {
        isError: true,
        content: [{ type: "text" as const, text: JSON.stringify(result.error, null, 2) }],
      };
    }
    return {
      content: [{ type: "text" as const, text: JSON.stringify(result.data, null, 2) }],
    };
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

await main().catch((err) => {
  // stderr only — stdio transport uses stdout
  process.stderr.write(
    `forkctl server fatal: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
