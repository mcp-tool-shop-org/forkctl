import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { newFixture, type FixtureRepo } from "./_helpers/rename-fixtures.js";
import { TOOLS } from "../src/tools/registry.js";

const originalArgv = process.argv;
const originalExitCode = process.exitCode;
let fx: FixtureRepo;
beforeEach(() => {
  fx = newFixture("forkctl-entry-");
  vi.stubEnv("FORKCTL_STATE_DIR", fx.resolve("state"));
  vi.stubEnv("GITHUB_TOKEN", undefined);
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw new Error("unexpected fatal exit " + code);
  });
});
afterEach(() => {
  process.argv = originalArgv;
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.doUnmock("@modelcontextprotocol/sdk/server/stdio.js");
  fx.cleanup();
});

async function cli(...args: string[]) {
  vi.resetModules();
  process.argv = ["node", "forkctl", ...args];
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    await import("../src/cli.js");
    return {
      code: process.exitCode,
      out: stdout.mock.calls.map(([s]) => s).join(""),
      err: stderr.mock.calls.map(([s]) => s).join(""),
    };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

describe("CLI without a token", () => {
  it("runs local commands and preserves their own errors", async () => {
    const handoff = await cli("emit-handoff", "me/repo", "--source", "up/repo");
    expect(handoff.code).toBe(0);
    expect(JSON.parse(handoff.out)).toMatchObject({ destination: "me/repo", source: "up/repo" });
    const receipt = await cli("receipt", "missing", "--json");
    expect(receipt.code).toBe(1);
    expect(JSON.parse(receipt.out).error.code).toBe("OPERATION_NOT_FOUND");
    const log = await cli("audit-log", "--tool", "forkctl_receipt", "--ok", "false", "--json");
    expect(JSON.parse(log.out).data.count).toBe(1);
  });

  it("preserves JSON errors, human-readable hints and input validation order", async () => {
    const invalid = await cli("assess", "invalid", "--json");
    expect(JSON.parse(invalid.out).error.code).toBe("INVALID_INPUT");
    const human = await cli("assess", "me/repo");
    expect(human).toMatchObject({ code: 1, out: "" });
    expect(human.err).toMatch(/ERROR MISSING_TOKEN:.*\nhint: .*GITHUB_TOKEN/);
    const log = await cli("audit-log", "--json");
    expect(JSON.parse(log.out).data.count).toBe(2);
  });

  it.each([
    "assess me/repo --goal experiment",
    "choose-path me/repo --goal experiment",
    "make-forkable me/repo --mode plan",
    "preflight-policy me/repo",
    "create-fork me/repo --destination-org team --name copy",
    "create-from-template me/repo --owner team --name copy --description hello",
    "check-operation example",
    "bootstrap me/repo --profile experiment --source up/repo",
    "configure-upstream me/repo --source up/repo",
    "scan-drift me/repo --source up/repo",
    "sync me/repo --branch main",
    "diagnose-divergence me/repo --branch main",
    "propose-sync-pr me/repo --branch main",
    "list-forks --source up/repo --limit 2",
    "fleet-health --limit 3",
    "batch-sync me/repo --branch main --fail-fast-after 1",
  ])("reports missing credentials before invoking %s", async (args) => {
    const result = await cli(...args.split(" "), "--json");
    expect(result).toMatchObject({ code: 1, err: "" });
    expect(JSON.parse(result.out)).toMatchObject({
      ok: false, error: { code: "MISSING_TOKEN", hint: expect.stringContaining("GITHUB_TOKEN") },
    });
  });

  it("can plan, apply and roll back a local rename", async () => {
    fx.write("repo/notes.md", "forkctl\n");
    const root = fx.resolve("repo");
    const plan = await cli("rename", "plan", root, "--from", "forkctl", "--to", "next",
      "--layers", "textual", "--no-deep-ts", "--strings", "off", "--json");
    const apply = await cli("rename", "apply", root, "--plan", JSON.parse(plan.out).data.planPath,
      "--no-verify", "--json");
    const id = JSON.parse(apply.out).data.receipt.snapshotId;
    const rollback = await cli("rename", "rollback", root, "--snapshot-id", id, "--json");
    expect(JSON.parse(rollback.out)).toMatchObject({ ok: true, data: { restoredFrom: id } });
  });
});

it("starts MCP, lists all tools and stays usable after a failed remote call", async () => {
  vi.resetModules();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  vi.doMock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
    StdioServerTransport: class { constructor() { return serverSide; } },
  }));
  process.argv = ["node", "forkctl", "mcp"];
  await import("../src/cli.js");
  const client = new Client({ name: "test", version: "1" });
  try {
    await client.connect(clientSide);
    const { tools } = await client.listTools();
    expect(tools.map(t => t.name)).toEqual(TOOLS.map(t => t.name));
    expect(tools.filter(t => t.annotations?.openWorldHint === false)).toHaveLength(6);
    const call = (name: string, args: Record<string, unknown>) =>
      client.callTool({ name, arguments: args });
    const failed = await call("forkctl_assess", { repo: "me/repo" });
    expect(failed.isError).toBe(true);
    expect(JSON.stringify(failed.content)).toContain("MISSING_TOKEN");
    const local = await call("forkctl_emit_handoff", { destination: "me/repo" });
    expect(local.isError).toBeFalsy();
    expect(JSON.stringify(local.content)).toContain("me/repo");
    expect((await call("forkctl_audit_log", {})).isError).toBeFalsy();
    expect((await call("unknown", {})).isError).toBe(true);
  } finally {
    await client.close();
  }
});
