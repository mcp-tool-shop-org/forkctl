import { promises as fs, readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { newFixture, type FixtureRepo } from "../_helpers/rename-fixtures.js";
import { runIdentityPass } from "../../src/lib/rename/identity/index.js";
import { readmeMdEditor } from "../../src/lib/rename/identity/simple-text.js";
import { runDeepTsPass } from "../../src/lib/rename/deep-ts.js";
import { walkRepo } from "../../src/lib/rename/walk.js";
import { buildVariantSet } from "../../src/lib/rename/variants.js";

describe("identity pass single-walk performance", () => {
  let fx: FixtureRepo;
  afterEach(() => {
    vi.restoreAllMocks();
    fx?.cleanup();
  });

  it("performs zero directory reads when pre-walked allowed set is provided and skips excluded dirs", async () => {
    fx = newFixture();
    fx.write("package.json", JSON.stringify({ name: "forkable" }, null, 2) + "\n");
    fx.write("settings.gradle.kts", 'rootProject.name = "forkable"\n');
    fx.write("vendor/sub/package.json", JSON.stringify({ name: "forkable" }, null, 2) + "\n");
    fx.write("vendor/go.mod", "module github.com/acme/forkable\n\ngo 1.22\n");
    fx.write("go.mod", "module github.com/acme/forkable\n\ngo 1.22\n");

    const walked = await walkRepo(fx.root, { exclude: ["vendor"] });
    const allowed = new Set(walked.map((f) => f.rel));

    const readdirSpy = vi.spyOn(fs, "readdir");
    const result = await runIdentityPass({
      repoRoot: fx.root,
      from: "forkable",
      to: "splitshift",
      variants: buildVariantSet("forkable", "splitshift"),
      apply: true,
      allowed,
    });

    // Zero directory traversals during the entire 10-editor identity pass.
    expect(readdirSpy).not.toHaveBeenCalled();
    expect(result.files.has("package.json")).toBe(true);
    expect(result.files.has("settings.gradle.kts")).toBe(true);
    expect(result.files.has("go.mod")).toBe(true);
    expect(result.files.has("vendor/sub/package.json")).toBe(false);
    expect(readFileSync(fx.resolve("vendor/sub/package.json"), "utf8")).toContain("forkable");
    expect(readFileSync(fx.resolve("settings.gradle.kts"), "utf8")).toContain("splitshift");
  });

  it("walks the repository at most once when allowed is omitted", async () => {
    fx = newFixture();
    fx.write("package.json", JSON.stringify({ name: "forkable" }, null, 2) + "\n");
    fx.write("sub/Cargo.toml", '[package]\nname = "forkable"\nversion = "0.1.0"\n');

    const readdirSpy = vi.spyOn(fs, "readdir");
    const result = await runIdentityPass({
      repoRoot: fx.root,
      from: "forkable",
      to: "splitshift",
      variants: buildVariantSet("forkable", "splitshift"),
      apply: false,
    });

    // Root + sub = exactly 2 readdir calls total (one single walk, not 13 walks).
    expect(readdirSpy).toHaveBeenCalledTimes(2);
    expect(result.files.has("package.json")).toBe(true);
    expect(result.files.has("sub/Cargo.toml")).toBe(true);
  });
});

describe("deep-ts pass lazy dependency resolution", () => {
  let fx: FixtureRepo;
  afterEach(() => {
    vi.restoreAllMocks();
    fx?.cleanup();
  });

  it("short-circuits before loading ts-morph when no walked TS file mentions a variant", async () => {
    fx = newFixture();
    fx.write("tsconfig.json", JSON.stringify({ include: ["*.ts"] }));
    fx.write("app.ts", "export const greeting = 'hello world';\n");

    const result = await runDeepTsPass({
      repoRoot: fx.root,
      variants: buildVariantSet("forkable", "splitshift"),
      apply: false,
    });
    expect(result.ran).toBe(true);
    expect(result.changes).toHaveLength(0);
  });

  it("skips resolveSourceFileDependencies when variant appears only in comments and no declaration matches", async () => {
    fx = newFixture();
    fx.write("tsconfig.json", JSON.stringify({ include: ["src/*.ts"] }));
    fx.write("src/app.ts", "// mentions Forkable in a comment only\nexport const answer = 42;\n");

    const tsMorph = await import("ts-morph");
    const resolveSpy = vi.spyOn(tsMorph.Project.prototype, "resolveSourceFileDependencies");

    const result = await runDeepTsPass({
      repoRoot: fx.root,
      variants: buildVariantSet("forkable", "splitshift"),
      apply: false,
    });
    expect(result.ran).toBe(true);
    expect(result.changes).toHaveLength(0);
    expect(resolveSpy).not.toHaveBeenCalled();
  });

  it("lazily resolves imported in-scope files once a matching declaration is found", async () => {
    fx = newFixture();
    // tsconfig only explicitly lists entry.ts; helper.ts is pulled in via import
    fx.write("tsconfig.json", JSON.stringify({ files: ["entry.ts"] }));
    fx.write("helper.ts", "export function makeHelper(v: number) { return v; }\n");
    fx.write("entry.ts", "import { makeHelper } from './helper';\nexport class ForkableRunner { run() { return makeHelper(1); } }\n");

    const tsMorph = await import("ts-morph");
    const resolveSpy = vi.spyOn(tsMorph.Project.prototype, "resolveSourceFileDependencies");

    const result = await runDeepTsPass({
      repoRoot: fx.root,
      variants: buildVariantSet("forkable", "splitshift"),
      apply: true,
    });
    expect(result.ran).toBe(true);
    expect(resolveSpy).toHaveBeenCalledTimes(1);
    expect(readFileSync(fx.resolve("entry.ts"), "utf8")).toContain("class SplitshiftRunner");
  });

  it("renames methods, properties, interfaces, types, enums, functions, variables, and readmeMdEditor via allowed set", async () => {
    fx = newFixture();
    fx.write("tsconfig.json", JSON.stringify({ include: ["*.ts"] }));
    fx.write(
      "all-kinds.ts",
      [
        "export interface ForkableConfig { flag: boolean }",
        "export type ForkableAlias = ForkableConfig;",
        "export enum ForkableKind { FORKABLE_ONE = 'one' }",
        "export function makeForkableItem() { return 1; }",
        "export const forkableConst = 2;",
        "export class Host { forkableProp = 1; forkableMethod() { return this.forkableProp; } }",
        "",
      ].join("\n"),
    );
    fx.write("README.md", "# forkable\n");

    const result = await runDeepTsPass({
      repoRoot: fx.root,
      variants: buildVariantSet("forkable", "splitshift"),
      apply: true,
    });
    expect(result.ran).toBe(true);
    const updated = readFileSync(fx.resolve("all-kinds.ts"), "utf8");
    expect(updated).toContain("SplitshiftConfig");
    expect(updated).toContain("SplitshiftAlias");
    expect(updated).toContain("SplitshiftKind");
    expect(updated).toContain("SPLITSHIFT_ONE");
    expect(updated).toContain("makeSplitshiftItem");
    expect(updated).toContain("splitshiftConst");
    expect(updated).toContain("splitshiftProp");
    expect(updated).toContain("splitshiftMethod");

    const walked = await walkRepo(fx.root);
    const allowed = new Set(walked.map((f) => f.rel));
    const readmeRes = await readmeMdEditor.run({
      repoRoot: fx.root,
      from: "forkable",
      to: "splitshift",
      variants: buildVariantSet("forkable", "splitshift"),
      apply: true,
      allowed,
    });
    expect(readmeRes).toHaveLength(1);
    expect(readFileSync(fx.resolve("README.md"), "utf8")).toContain("# splitshift");
  });
});
