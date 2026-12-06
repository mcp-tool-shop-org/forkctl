import { describe, expect, it } from "vitest";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { TOOLS } from "../src/tools/registry.js";
import { toolInputJsonSchema } from "../src/tools/json-schema.js";

/**
 * Mirror of the `tools/list` payload the MCP server builds in src/server.ts.
 * Kept here (rather than imported) because server.ts runs its stdio `main()`
 * on import; this helper reproduces the exact same mapping shape so the tests
 * assert against what the server emits. If server.ts's mapping changes, this
 * must change with it.
 */
function serverToolList() {
  return TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: toolInputJsonSchema(t.inputSchema) as Record<string, unknown>,
    annotations: t.annotations,
  }));
}

/**
 * The four MCP behavior-hint keys every tool must declare.
 */
const HINT_KEYS = [
  "readOnlyHint",
  "destructiveHint",
  "idempotentHint",
  "openWorldHint",
] as const;

type HintKey = (typeof HINT_KEYS)[number];
type Hints = Record<HintKey, boolean>;

/**
 * Behavior-accurate expected hints for every registered tool.
 *
 * Derived from a handler-by-handler audit of what each tool actually does:
 *   - readOnlyHint:true  only for handlers with zero writes / subprocess
 *                        (GitHub GET reads and pure in-memory/local-DB reads).
 *   - openWorldHint:true only for handlers that reach the GitHub API.
 *   - destructiveHint:true only for the rename apply/rollback handlers, which
 *                        rewrite or discard existing working-tree state.
 * This table is the contract; if a handler's effects change, both the handler's
 * annotations and this table must change together.
 */
const EXPECTED: Record<string, Hints> = {
  // Assessment — pure GitHub reads
  forkctl_assess: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  forkctl_choose_path: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  // make_forkable can open a branch/PR (mode=pr) — additive writes, dup PR is not a no-op
  forkctl_make_forkable: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  // Execution
  forkctl_preflight_policy: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  forkctl_create_fork: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  forkctl_create_from_template: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  forkctl_check_operation: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  // Bootstrap
  forkctl_bootstrap: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  forkctl_configure_upstream: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  forkctl_scan_drift: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  // emit_handoff is pure in-memory formatting — no network at all
  forkctl_emit_handoff: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  // Sync
  forkctl_sync: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  forkctl_diagnose_divergence: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  forkctl_propose_sync_pr: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  // Fleet
  forkctl_list_forks: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  forkctl_fleet_health: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  forkctl_batch_sync: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  // Receipts — local SQLite reads only
  forkctl_receipt: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  forkctl_audit_log: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  // Rename (L7) — local filesystem / git, no network
  forkctl_rename_plan: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  forkctl_rename_apply: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  forkctl_rename_rollback: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
};

function hasAllFourBooleanHints(a: unknown, label: string): void {
  expect(a, `${label}: annotations present`).toBeTypeOf("object");
  expect(a, `${label}: annotations non-null`).not.toBeNull();
  const rec = a as Record<string, unknown>;
  for (const key of HINT_KEYS) {
    expect(rec, `${label}: has ${key}`).toHaveProperty(key);
    expect(typeof rec[key], `${label}: ${key} is boolean`).toBe("boolean");
  }
  // No surprise hint keys beyond the four booleans (title is allowed by MCP but
  // this server does not emit it).
  const extras = Object.keys(rec).filter((k) => !HINT_KEYS.includes(k as HintKey));
  expect(extras, `${label}: no unexpected annotation keys`).toEqual([]);
}

describe("tool annotations — registry descriptors", () => {
  it("every registered tool declares all four boolean hints", () => {
    expect(TOOLS.length).toBe(22);
    for (const t of TOOLS) {
      hasAllFourBooleanHints(t.annotations, t.name);
    }
  });

  it("100% of tools are covered — EXPECTED matches the registry exactly", () => {
    const registered = TOOLS.map((t) => t.name).sort();
    const expected = Object.keys(EXPECTED).sort();
    expect(expected).toEqual(registered);
  });

  it("each tool's hints are behavior-accurate (match the audited table)", () => {
    for (const t of TOOLS) {
      expect(t.annotations, t.name).toEqual(EXPECTED[t.name]);
    }
  });
});

describe("tool annotations — anti-Caution invariants", () => {
  it("a read-only tool is never also destructive, and is always idempotent", () => {
    for (const t of TOOLS) {
      if (t.annotations.readOnlyHint) {
        expect(t.annotations.destructiveHint, t.name).toBe(false);
        expect(t.annotations.idempotentHint, t.name).toBe(true);
      }
    }
  });

  it("only the rename apply/rollback handlers are flagged destructive", () => {
    const destructive = TOOLS.filter((t) => t.annotations.destructiveHint).map((t) => t.name).sort();
    expect(destructive).toEqual(["forkctl_rename_apply", "forkctl_rename_rollback"]);
    // A destructive tool is, by definition, a writer (never read-only).
    for (const t of TOOLS) {
      if (t.annotations.destructiveHint) expect(t.annotations.readOnlyHint, t.name).toBe(false);
    }
  });

  it("open-world is set for exactly the GitHub-reaching tools (local tools are closed-world)", () => {
    const openWorld = TOOLS.filter((t) => t.annotations.openWorldHint).map((t) => t.name).sort();
    expect(openWorld).toEqual([
      "forkctl_assess",
      "forkctl_batch_sync",
      "forkctl_bootstrap",
      "forkctl_check_operation",
      "forkctl_choose_path",
      "forkctl_configure_upstream",
      "forkctl_create_fork",
      "forkctl_create_from_template",
      "forkctl_diagnose_divergence",
      "forkctl_fleet_health",
      "forkctl_list_forks",
      "forkctl_make_forkable",
      "forkctl_preflight_policy",
      "forkctl_propose_sync_pr",
      "forkctl_scan_drift",
      "forkctl_sync",
    ]);
    // The closed-world set is the local tools: handoff formatting, local DB
    // reads, and the three on-disk rename tools.
    const closedWorld = TOOLS.filter((t) => !t.annotations.openWorldHint).map((t) => t.name).sort();
    expect(closedWorld).toEqual([
      "forkctl_audit_log",
      "forkctl_emit_handoff",
      "forkctl_receipt",
      "forkctl_rename_apply",
      "forkctl_rename_plan",
      "forkctl_rename_rollback",
    ]);
  });
});

describe("tool annotations — tools/list payload shape", () => {
  it("emits one entry per registered tool, preserving names and order", () => {
    const list = serverToolList();
    expect(list).toHaveLength(TOOLS.length);
    expect(list.map((e) => e.name)).toEqual(TOOLS.map((t) => t.name));
  });

  it("every entry carries all four boolean hints and an input schema", () => {
    for (const entry of serverToolList()) {
      hasAllFourBooleanHints(entry.annotations, entry.name);
      expect(entry.inputSchema, entry.name).toBeTypeOf("object");
      expect(entry.annotations, entry.name).toEqual(EXPECTED[entry.name]);
    }
  });
});

describe("tool annotations — tools/list over a live MCP session", () => {
  it("a client sees all four hints on 100% of tools via tools/list", async () => {
    const server = new Server(
      { name: "forkctl-test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: serverToolList() }));

    const client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: {} });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const res = await client.listTools();
      expect(res.tools).toHaveLength(TOOLS.length);
      for (const tool of res.tools) {
        hasAllFourBooleanHints(tool.annotations, tool.name);
        expect(tool.annotations, tool.name).toEqual(EXPECTED[tool.name]);
      }
    } finally {
      await client.close();
      await server.close();
    }
  });
});
