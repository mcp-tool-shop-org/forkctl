import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { dispatch } from "../src/dispatch.js";
import { AuditLog } from "../src/lib/audit.js";
import { scanFile } from "../src/lib/drift.js";
import { asForkctlError, ForkctlError, redact } from "../src/lib/errors.js";
import { parseRepoRef, scrubToken } from "../src/lib/github.js";
import { Operations } from "../src/lib/operations.js";
import { scoreReadiness, type RepoSnapshot } from "../src/lib/readiness.js";
import {
  BRAND_CATEGORIES,
  classifyBrandCategory,
  countByBrandCategory,
  filesByBrandCategory,
} from "../src/lib/rename/categories.js";
import { packageJsonEditor } from "../src/lib/rename/identity/package-json.js";
import {
  buildVariantSet,
  buildWordBoundaryRegex,
  rewriteIdentifierVariants,
  rewriteTextual,
} from "../src/lib/rename/variants.js";
import { matchGlob } from "../src/lib/rename/walk.js";
import { openState } from "../src/lib/state.js";
import { AssessInputSchema, ChoosePathInputSchema, MakeForkableInputSchema } from "../src/schemas/assess.js";
import { BootstrapInputSchema } from "../src/schemas/bootstrap.js";
import { RepoRefSchema } from "../src/schemas/common.js";
import { CreateForkInputSchema, CreateFromTemplateInputSchema } from "../src/schemas/execution.js";
import { BatchSyncInputSchema } from "../src/schemas/fleet.js";
import { AuditLogInputSchema } from "../src/schemas/receipts.js";
import { RenamePlanInputSchema } from "../src/schemas/rename.js";
import { ProposeSyncPrInputSchema, SyncInputSchema } from "../src/schemas/sync.js";
import { TOOLS } from "../src/tools/registry.js";

const VALID_SEG_CHAR = fc.constantFrom(
  ..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-".split(""),
);

const validGitHubSegment = fc
  .array(VALID_SEG_CHAR, { minLength: 1, maxLength: 30 })
  .map((chars) => chars.join(""))
  .filter((s) => s !== "." && s !== "..");

const validCanonicalName = fc
  .tuple(
    fc.constantFrom(..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".split("")),
    fc.array(
      fc.constantFrom(..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-".split("")),
      { minLength: 0, maxLength: 24 },
    ),
  )
  .map(([head, tail]) => head + tail.join(""));

describe("fuzz: parseRepoRef & RepoRefSchema", () => {
  it("accepts all valid non-traversal owner/repo pairs and keeps schema + parser aligned", () => {
    fc.assert(
      fc.property(validGitHubSegment, validGitHubSegment, (owner, repo) => {
        const ref = `${owner}/${repo}`;
        expect(RepoRefSchema.safeParse(ref).success).toBe(true);
        expect(parseRepoRef(ref)).toEqual({ owner, repo });
      }),
      { numRuns: 200 },
    );
  });

  it("never throws unhandled errors on arbitrary strings and always rejects . or .. segments", () => {
    fc.assert(
      fc.property(fc.string(), (raw) => {
        try {
          const parsed = parseRepoRef(raw);
          expect(parsed.owner).not.toBe(".");
          expect(parsed.owner).not.toBe("..");
          expect(parsed.repo).not.toBe(".");
          expect(parsed.repo).not.toBe("..");
          expect(RepoRefSchema.safeParse(`${parsed.owner}/${parsed.repo}`).success).toBe(true);
        } catch (err) {
          expect(err).toBeInstanceOf(ForkctlError);
          expect((err as ForkctlError).code).toBe("BAD_REPO_REF");
        }
      }),
      { numRuns: 300 },
    );

    for (const bad of ["./.", "../..", "./repo", "../repo", "owner/.", "owner/.."]) {
      expect(RepoRefSchema.safeParse(bad).success).toBe(false);
      expect(() => parseRepoRef(bad)).toThrow(ForkctlError);
    }
  });
});

describe("fuzz: Zod input schemas & dispatch boundary", () => {
  const schemas = [
    AssessInputSchema,
    ChoosePathInputSchema,
    MakeForkableInputSchema,
    CreateForkInputSchema,
    CreateFromTemplateInputSchema,
    BootstrapInputSchema,
    RenamePlanInputSchema,
    AuditLogInputSchema,
    SyncInputSchema,
    ProposeSyncPrInputSchema,
    BatchSyncInputSchema,
  ];

  it("safeParse never throws on arbitrary unknown JSON-like inputs", () => {
    fc.assert(
      fc.property(fc.anything(), (payload) => {
        for (const schema of schemas) {
          const res = schema.safeParse(payload);
          expect(typeof res.success).toBe("boolean");
        }
      }),
      { numRuns: 150 },
    );
  });

  it("dispatch rejects invalid arbitrary payloads with INVALID_INPUT and never leaks stack", async () => {
    const db = openState(":memory:");
    const ctx = {
      octokit: {} as never,
      db,
      operations: new Operations(db),
    };
    const tools = TOOLS;

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: tools.length - 1 }),
        fc.oneof(fc.constant(null), fc.string(), fc.integer(), fc.array(fc.anything())),
        async (idx, badInput) => {
          const tool = tools[idx]!;
          const result = await dispatch(tool, badInput, ctx);
          expect(result.ok).toBe(false);
          if (!result.ok) {
            expect(result.error.code).toBe("INVALID_INPUT");
            expect(result.error).not.toHaveProperty("stack");
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("fuzz: redaction, token scrubbing & audit log", () => {
  const tokenTail = fc
    .array(
      fc.constantFrom(..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_".split("")),
      { minLength: 20, maxLength: 40 },
    )
    .map((a) => a.join(""));

  const base64Token = fc
    .array(
      fc.constantFrom(..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/._-=".split("")),
      { minLength: 16, maxLength: 48 },
    )
    .map((a) => a.join(""));

  it("redacts GitHub PATs and Bearer tokens (including +/= chars) in arbitrary wrappers", () => {
    fc.assert(
      fc.property(fc.string(), tokenTail, base64Token, fc.string(), (pre, ghTail, bearerVal, post) => {
        const ghToken = `ghp_${ghTail}`;
        const err = asForkctlError(new Error(`${pre} ${ghToken} Bearer ${bearerVal} ${post}`));
        expect(err.message).not.toContain(ghToken);
        expect(err.message).not.toContain(bearerVal);
        expect(scrubToken(`${pre} ${ghToken} ${post}`)).not.toContain(ghToken);
        expect(redact(`Bearer ${bearerVal}`)).toBe("Bearer [redacted-token]");
      }),
      { numRuns: 150 },
    );
  });

  it("AuditLog.record persists redacted tokens for nested arbitrary payloads", () => {
    const db = openState(":memory:");
    const audit = new AuditLog(db);
    fc.assert(
      fc.property(tokenTail, fc.string(), (tail, note) => {
        const secret = `github_pat_${tail}`;
        const entry = audit.record({
          tool: "fuzz_tool",
          input: { token: secret, nested: [note, `prefix ${secret} suffix`] },
          ok: true,
          result: { ok: true },
        });
        const serialized = JSON.stringify(entry.input);
        expect(serialized).not.toContain(secret);
      }),
      { numRuns: 80 },
    );
  });
});

describe("fuzz: rename variants, rewriteTextual & rewriteIdentifierVariants", () => {
  it("buildVariantSet, buildWordBoundaryRegex, and rewriteTextual handle arbitrary canonical names without throwing", () => {
    fc.assert(
      fc.property(validCanonicalName, validCanonicalName, fc.string(), (from, to, text) => {
        const variants = buildVariantSet(from, to);
        const re = buildWordBoundaryRegex(variants);
        expect(re).toBeInstanceOf(RegExp);
        const { output, hits } = rewriteTextual(text, variants);
        expect(typeof output).toBe("string");
        expect(Array.isArray(hits)).toBe(true);
      }),
      { numRuns: 150 },
    );
  });

  it("rewriteIdentifierVariants does not cascade-double-rewrite when `to` contains `from`", () => {
    const prefixOrSuffix = fc
      .array(fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789".split("")), {
        minLength: 2,
        maxLength: 8,
      })
      .map((a) => a.join(""));

    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz".split("")), { minLength: 3, maxLength: 10 }).map((a) => a.join("")),
        prefixOrSuffix,
        fc.boolean(),
        (base, affix, isPrefix) => {
          const to = isPrefix ? `${affix}-${base}` : `${base}-${affix}`;
          const variants = buildVariantSet(base, to);
          const pascalBase = variants.PascalCase.from;
          const pascalTo = variants.PascalCase.to;
          expect(rewriteIdentifierVariants(base, variants)).toBe(variants["kebab-case"].to);
          expect(rewriteIdentifierVariants(`${pascalBase}Error`, variants)).toBe(`${pascalTo}Error`);
        },
      ),
      { numRuns: 120 },
    );
  });
});

describe("fuzz: matchGlob", () => {
  const seg = fc
    .array(fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789_-".split("")), {
      minLength: 1,
      maxLength: 10,
    })
    .map((a) => a.join(""));

  it("correctly matches nested paths with ** and **/ without double-expanding *", () => {
    fc.assert(
      fc.property(fc.array(seg, { minLength: 1, maxLength: 5 }), seg, (dirs, file) => {
        const rel = `${dirs.join("/")}/${file}.ts`;
        expect(matchGlob("**/*.ts", rel)).toBe(true);
        expect(matchGlob(`${dirs[0]}/**`, rel)).toBe(true);
        expect(matchGlob(`${dirs[0]}/**/${file}.ts`, rel)).toBe(true);
      }),
      { numRuns: 150 },
    );
  });

  it("never throws on arbitrary pattern and path strings", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (pattern, relPath) => {
        const res = matchGlob(pattern, relPath);
        expect(typeof res).toBe("boolean");
      }),
      { numRuns: 200 },
    );
  });
});

describe("fuzz: scanFile drift detection", () => {
  it("never throws on arbitrary content or regex-metachar sourceOwner and redacts leaked secrets", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), fc.string(), (path, content, sourceOwner) => {
        const findings = scanFile(path, content, sourceOwner || undefined);
        expect(Array.isArray(findings)).toBe(true);
        for (const f of findings) {
          if (f.code.startsWith("LEAKED_")) {
            expect(f.evidence).toBe("<redacted>");
          }
        }
      }),
      { numRuns: 200 },
    );
  });
});

describe("fuzz: scoreReadiness invariants", () => {
  const snapshotArb: fc.Arbitrary<RepoSnapshot> = fc.record({
    owner: validGitHubSegment,
    repo: validGitHubSegment,
    description: fc.option(fc.string(), { nil: null }),
    homepage: fc.option(fc.string(), { nil: null }),
    visibility: fc.constantFrom("public", "private", "internal"),
    archived: fc.boolean(),
    isTemplate: fc.boolean(),
    defaultBranch: fc.constantFrom("main", "trunk", "master", "dev", "release"),
    branchCount: fc.integer({ min: 0, max: 500 }),
    topics: fc.array(fc.string(), { maxLength: 10 }),
    stars: fc.nat(100000),
    forks: fc.nat(50000),
    openIssues: fc.nat(5000),
    daysSinceLastCommit: fc.option(fc.integer({ min: 0, max: 5000 }), { nil: null }),
    workflowsCount: fc.integer({ min: 0, max: 20 }),
    license: fc.option(
      fc.record({
        spdxId: fc.option(fc.constantFrom("MIT", "Apache-2.0", "NOASSERTION"), { nil: null }),
        name: fc.option(fc.string(), { nil: null }),
      }),
      { nil: null },
    ),
    hasReadme: fc.boolean(),
    readmeLength: fc.integer({ min: 0, max: 20000 }),
    hasContributing: fc.boolean(),
    hasCodeOfConduct: fc.boolean(),
    hasSecurityPolicy: fc.boolean(),
    hasPullRequestTemplate: fc.boolean(),
    hasIssueTemplate: fc.boolean(),
    hasEnvExample: fc.boolean(),
    hasCodeowners: fc.boolean(),
    hasDevcontainer: fc.boolean(),
    hasDockerfile: fc.boolean(),
  });

  it("always produces bounded scores [0, 100], valid category weights, and <= 5 nextActions", () => {
    fc.assert(
      fc.property(snapshotArb, (snap) => {
        const report = scoreReadiness(snap);
        expect(Number.isInteger(report.score)).toBe(true);
        expect(report.score).toBeGreaterThanOrEqual(0);
        expect(report.score).toBeLessThanOrEqual(100);
        expect(report.nextActions.length).toBeLessThanOrEqual(5);
        const weightSum = report.categories.reduce((acc, c) => acc + c.weight, 0);
        expect(weightSum).toBeCloseTo(1, 6);
        for (const c of report.categories) {
          expect(c.score).toBeGreaterThanOrEqual(0);
          expect(c.score).toBeLessThanOrEqual(100);
        }
      }),
      { numRuns: 200 },
    );
  });
});

describe("fuzz: brand category aggregation & packageJsonEditor resilience", () => {
  const changeArb = fc.record({
    file: fc.constantFrom("src/a.ts", "src/b.ts", "README.md", "package.json"),
    layer: fc.constantFrom("identity" as const, "symbols" as const, "textual" as const),
    kind: fc.constantFrom(
      "TypeScript:identifier",
      "TypeScript:string",
      "package.json:name",
      "markdown:bulk",
    ),
    before: fc.string({ maxLength: 40 }),
    after: fc.string({ maxLength: 40 }),
  });

  it("countByBrandCategory partitions all changes and filesByBrandCategory stays bounded", () => {
    fc.assert(
      fc.property(fc.array(changeArb, { maxLength: 50 }), (changes) => {
        const counts = countByBrandCategory(changes);
        const files = filesByBrandCategory(changes);
        const total = BRAND_CATEGORIES.reduce((acc, k) => acc + counts[k], 0);
        expect(total).toBe(changes.length);
        for (const c of changes) {
          expect(BRAND_CATEGORIES).toContain(classifyBrandCategory(c));
        }
        const uniqueFiles = new Set(changes.map((c) => c.file)).size;
        for (const k of BRAND_CATEGORIES) {
          expect(files[k]).toBeGreaterThanOrEqual(0);
          expect(files[k]).toBeLessThanOrEqual(uniqueFiles);
        }
      }),
      { numRuns: 150 },
    );
  });

  it("packageJsonEditor safely ignores non-object JSON (null, arrays, primitives)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "forkctl-fuzz-pkg-"));
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom("null", "[]", "123", '"hello"', "true", "{invalid json"),
          async (rawContent) => {
            await writeFile(join(dir, "package.json"), rawContent, "utf8");
            const res = await packageJsonEditor.run({
              repoRoot: dir,
              from: "forkable",
              to: "forkctl",
              variants: buildVariantSet("forkable", "forkctl"),
              apply: false,
            });
            expect(Array.isArray(res)).toBe(true);
          },
        ),
        { numRuns: 12 },
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
