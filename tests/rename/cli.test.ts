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
    } else {
      expect(input).toMatchObject({ verify, regenerateLockfiles: regenerate });
    }
  } finally {
    fixture.cleanup();
  }
});
