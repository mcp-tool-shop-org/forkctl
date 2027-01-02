import { afterEach, expect, it, vi } from "vitest";
import { newFixture } from "../_helpers/rename-fixtures.js";

const argv = process.argv;
const code = process.exitCode;
afterEach(() => {
  process.argv = argv;
  process.exitCode = code;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.doUnmock("../../src/dispatch.js");
});

it.each([
  { args: ["plan", ".", "--from", "old", "--to", "new"], deep: undefined },
  { args: ["plan", ".", "--from", "old", "--to", "new", "--deep-ts"], deep: true },
  { args: ["plan", ".", "--from", "old", "--to", "new", "--no-deep-ts"], deep: false },
  { args: ["apply", ".", "--plan", "plan.json"], verify: false, regenerate: false },
  { args: ["apply", ".", "--plan", "plan.json", "--verify", "--regenerate-lockfiles"], verify: true, regenerate: true },
])("passes rename flags through the CLI ($args)", async ({ args, deep, verify, regenerate }) => {
  vi.resetModules();
  const fixture = newFixture();
  try {
    vi.stubEnv("FORKCTL_STATE_DIR", fixture.root);
    vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    process.argv = ["node", "forkctl", "rename", ...args];
    const dispatch = vi.fn(async (_tool: unknown, _input: Record<string, unknown>) => ({ ok: true, data: {} }));
    vi.doMock("../../src/dispatch.js", () => ({ dispatch }));
    await import("../../src/cli.js");
    expect(dispatch).toHaveBeenCalledTimes(1);
    const input = dispatch.mock.calls[0]![1];
    if (args[0] === "plan") {
      expect(input.deepTs).toBe(deep);
      expect(input.lockfileStrategy).toBe("skip");
      expect(input.preserveHistory).toBe(true);
    } else {
      expect(input).toMatchObject({ verify, regenerateLockfiles: regenerate });
    }
  } finally {
    fixture.cleanup();
  }
});

it("86240058: parses --forks, --since-ms, --no-preserve-history, and case-insensitive --ok cleanly", async () => {
  const cases: Array<{ argv: string[]; tool: string; match: Record<string, unknown> }> = [
    {
      argv: ["fleet-health", "--forks", "org/a", "org/b", "--limit", "10"],
      tool: "forkctl_fleet_health",
      match: { forks: ["org/a", "org/b"], limit: 10 },
    },
    {
      argv: ["audit-log", "--ok", "TRUE", "--since-ms", "1700000000000", "--limit", "20"],
      tool: "forkctl_audit_log",
      match: { ok: true, sinceMs: 1700000000000, limit: 20 },
    },
    {
      argv: ["audit-log", "--ok", "False"],
      tool: "forkctl_audit_log",
      match: { ok: false, limit: 50 },
    },
    {
      argv: ["rename", "plan", ".", "--from", "old", "--to", "new", "--no-preserve-history"],
      tool: "forkctl_rename_plan",
      match: { preserveHistory: false },
    },
  ];

  for (const c of cases) {
    vi.resetModules();
    const fixture = newFixture();
    try {
      vi.stubEnv("FORKCTL_STATE_DIR", fixture.root);
      vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
      vi.spyOn(process.stdout, "write").mockReturnValue(true);
      process.argv = ["node", "forkctl", ...c.argv];
      const dispatch = vi.fn(async (_tool: unknown, _input: Record<string, unknown>) => ({ ok: true, data: {} }));
      vi.doMock("../../src/dispatch.js", () => ({ dispatch }));
      await import("../../src/cli.js");
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(dispatch.mock.calls[0]![1]).toMatchObject(c.match);
    } finally {
      fixture.cleanup();
    }
  }
});

it.each([
  ["audit-log", "--ok", "yes"],
  ["audit-log", "--since-ms", "123abc"],
  ["list-forks", "--limit", "10xyz"],
  ["batch-sync", "org/a", "--fail-fast-after", "2.5"],
])("86240058: rejects invalid boolean/integer CLI flags (%s %s %s)", async (...cliArgs) => {
  vi.resetModules();
  const fixture = newFixture();
  try {
    vi.stubEnv("FORKCTL_STATE_DIR", fixture.root);
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("COMMANDER_EXIT");
    }) as never);
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    process.argv = ["node", "forkctl", ...cliArgs];
    const dispatch = vi.fn(async () => ({ ok: true, data: {} }));
    vi.doMock("../../src/dispatch.js", () => ({ dispatch }));
    await expect(import("../../src/cli.js")).rejects.toThrow("COMMANDER_EXIT");
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(dispatch).not.toHaveBeenCalled();
  } finally {
    fixture.cleanup();
  }
});
