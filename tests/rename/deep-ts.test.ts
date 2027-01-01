import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newFixture, type FixtureRepo } from "../_helpers/rename-fixtures.js";
import { runDeepTsPass } from "../../src/lib/rename/deep-ts.js";
import { walkRepo } from "../../src/lib/rename/walk.js";
import { buildVariantSet } from "../../src/lib/rename/variants.js";

describe("deep TypeScript pass", () => {
  let fx: FixtureRepo;
  beforeEach(() => {
    fx = newFixture();
    fx.write("tsconfig.json", JSON.stringify({ include: ["*.ts"] }));
    fx.write("lib.ts", "export class Forkable<T> { value?: T }\n");
    fx.write("index.ts", "export { Forkable } from './lib';\n");
    fx.write("other.ts", "function check() { const Forkable = 1; return Forkable; }\n");
  });
  afterEach(() => fx.cleanup());
  const read = (file: string) => readFileSync(fx.resolve(file), "utf8");
  const options = () => ({ repoRoot: fx.root, variants: buildVariantSet("forkable", "splitshift") });

  it("auto-detects tsconfig and previews re-exports without writing", async () => {
    const result = await runDeepTsPass({ ...options(), apply: false });
    expect(result.ran).toBe(true);
    expect(result.filesChanged).toEqual(new Set(["lib.ts", "index.ts"]));
    expect(read("index.ts")).toContain("export { Forkable }");
  });

  it("saves only included declarations and references", async () => {
    fx.write("ignored.ts", "export { Forkable } from './lib';\n");
    const files = await walkRepo(fx.root, { exclude: ["ignored.ts"] });
    const result = await runDeepTsPass({ ...options(), files, apply: true });
    expect(result.filesChanged).toEqual(new Set(["lib.ts", "index.ts"]));
    expect(read("lib.ts")).toBe("export class Splitshift<T> { value?: T }\n");
    expect(read("index.ts")).toBe("export { Splitshift } from './lib';\n");
    expect(read("ignored.ts")).toContain("export { Forkable }");
    expect(read("other.ts")).toContain("const Forkable = 1");
  });

  it("respects explicit opt-out", async () => {
    const result = await runDeepTsPass({ ...options(), apply: true, deepTs: false });
    expect(result).toMatchObject({ ran: false, skipReason: "opt-out" });
    expect(read("lib.ts")).toContain("Forkable<T>");
  });
});
