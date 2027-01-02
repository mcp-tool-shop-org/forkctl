/**
 * Plan-builder — orchestrates all passes in dry-run mode and produces a
 * `RenamePlan` artifact plus a diff preview.
 */

import { createHash } from "node:crypto";
import * as path from "node:path";
import type {
  RenameChange,
  RenameLayer,
  RenamePlan,
  RenameWarning,
  StringsMode,
  VariantEntry,
  VariantKey,
} from "../../schemas/rename.js";
import { countByBrandCategory, filesByBrandCategory } from "./categories.js";
import { runIdentityPass } from "./identity/index.js";
import { runSymbolsPass } from "./symbols.js";
import { runDeepTsPass } from "./deep-ts.js";
import { runTextualPass } from "./textual.js";
import { ALWAYS_EXCLUDED_DIRS } from "./exclusions.js";
import { runPostPass } from "./post.js";
import { writeSafeArtifactFile } from "./snapshot.js";
import { buildVariantSet, type VariantSet } from "./variants.js";
import { buildLanguageManifest, walkRepo } from "./walk.js";

export interface BuildPlanOptions {
  repoRoot: string;
  from: string;
  to: string;
  layers: RenameLayer[];
  exclude: string[];
  lockfileStrategy: "regenerate" | "skip";
  deepTs?: boolean | undefined;
  preserveComments: boolean;
  preserveHistory?: boolean;
  /** Product-brand mode — emits categorized counts in the plan. */
  brand?: boolean;
  /** String-literal gate mode. Defaults to `all` (unchanged v1.1.0 behavior)
   *  when brand is false, `review` when brand is true. */
  stringsMode?: StringsMode;
}

function variantsToSchemaRecord(v: VariantSet): Record<VariantKey, VariantEntry> {
  return {
    "kebab-case": v["kebab-case"],
    snake_case: v.snake_case,
    camelCase: v.camelCase,
    PascalCase: v.PascalCase,
    SCREAMING_SNAKE: v.SCREAMING_SNAKE,
    "dot.case": v["dot.case"],
    "Title Case": v["Title Case"],
  };
}

export function hashPlanInput(opts: BuildPlanOptions): string {
  const h = createHash("sha256");
  h.update(JSON.stringify({
    from: opts.from,
    to: opts.to,
    layers: [...opts.layers].sort(),
    path: path.resolve(opts.repoRoot),
    exclude: [...opts.exclude].sort(),
    lockfileStrategy: opts.lockfileStrategy,
    deepTs: opts.deepTs,
    preserveComments: opts.preserveComments,
    preserveHistory: opts.preserveHistory ?? true,
    brand: opts.brand ?? false,
    stringsMode: opts.stringsMode ?? (opts.brand ? "review" : "all"),
  }));
  return h.digest("hex").slice(0, 16);
}

export async function buildRenamePlan(opts: BuildPlanOptions): Promise<{ plan: RenamePlan; changes: RenameChange[]; warnings: RenameWarning[] }> {
  const variants = buildVariantSet(opts.from, opts.to);
  const warnings: RenameWarning[] = [];
  const allChanges: RenameChange[] = [];
  const walked = await walkRepo(opts.repoRoot, { exclude: opts.exclude });
  const langMan = buildLanguageManifest(walked);

  const effectiveStringsMode = opts.stringsMode ?? (opts.brand ? "review" : "all");
  const plan: RenamePlan = {
    options: {
      exclude: opts.exclude,
      preserveComments: opts.preserveComments,
      preserveHistory: opts.preserveHistory ?? true,
      deepTs: opts.deepTs,
      brand: opts.brand ?? false,
      stringsMode: effectiveStringsMode,
    },
    from: opts.from,
    to: opts.to,
    path: path.resolve(opts.repoRoot),
    createdAt: new Date().toISOString(),
    variants: variantsToSchemaRecord(variants),
    layers: {},
    excluded: [...ALWAYS_EXCLUDED_DIRS, ...opts.exclude],
    warnings,
    totalFiles: 0,
    selectedLayers: opts.layers,
    lockfileStrategy: opts.lockfileStrategy,
    fingerprint: hashPlanInput(opts),
  };

  const identityFiles = new Set<string>();

  if (opts.layers.includes("identity")) {
    const r = await runIdentityPass({
      allowed: new Set(walked.map(file => file.rel)),
      protectCode: opts.preserveComments || effectiveStringsMode !== "all",
      repoRoot: opts.repoRoot,
      from: opts.from,
      to: opts.to,
      variants,
      apply: false,
    });
    for (const f of r.files) identityFiles.add(f);
    allChanges.push(...r.changes);
    plan.layers.identity = {
      files: r.files.size,
      hotspots: r.hotspots,
      changes: r.changes,
    };
  }

  if (opts.layers.includes("symbols")) {
    const r = await runSymbolsPass({
      repoRoot: opts.repoRoot,
      variants,
      apply: false,
      preserveComments: opts.preserveComments,
      files: walked,
      byLanguage: langMan.byLanguage,
      stringsMode: effectiveStringsMode,
    });
    if (!r.available) {
      warnings.push({
        code: "RENAME_SYMBOLS_UNAVAILABLE",
        message: "ast-grep not available — symbols pass skipped. Identifier-safe rewrites are not performed.",
      });
    }
    for (const w of r.warnings) warnings.push(w);
    allChanges.push(...r.changes);
    plan.layers.symbols = {
      files: r.filesChanged.size,
      byLanguage: r.byLanguage,
      changes: r.changes,
    };
  }

  // Pass C — deep-ts. Runs AFTER symbols, BEFORE textual. Auto-enabled when
  // tsconfig.json + ts-morph resolve; explicit opt-out via deepTs: false.
  // Can also be explicitly requested via layers including "deep-ts".
  const deepTsRequested =
    opts.layers.includes("deep-ts") || opts.deepTs !== false;
  if (deepTsRequested) {
    const r = await runDeepTsPass({
      files: walked,
      repoRoot: opts.repoRoot,
      variants,
      apply: false,
      deepTs: opts.deepTs,
    });
    if (r.ran) {
      allChanges.push(...r.changes);
      plan.layers.deepTs = {
        files: r.filesChanged.size,
        changes: r.changes,
      };
    }
    for (const w of r.warnings) warnings.push(w);
  }

  if (opts.layers.includes("textual")) {
    const r = await runTextualPass({
      repoRoot: opts.repoRoot,
      variants,
      apply: false,
      files: walked,
      skipFiles: identityFiles,
      preserveHistory: opts.preserveHistory,
    });
    allChanges.push(...r.changes);
    for (const w of r.warnings) warnings.push(w);
    plan.layers.textual = {
      files: r.filesChanged.size,
      hotspots: r.hotspots,
      changes: r.changes,
    };
  }

  if (opts.layers.includes("post")) {
    const r = await runPostPass({
      repoRoot: opts.repoRoot,
      variants,
      from: opts.from,
      to: opts.to,
      apply: false,
      lockfileStrategy: opts.lockfileStrategy,
      runVerify: false,
      exclude: opts.exclude,
      files: walked,
    });
    plan.layers.post = {
      lockfilesToRegenerate: r.lockfilesToRegenerate,
      pathsToMove: r.pathsToMove,
      assetsToRegen: r.assetsToRegen,
    };
    for (const w of r.warnings) warnings.push(w);
  }

  plan.totalFiles =
    (plan.layers.identity?.files ?? 0) +
    (plan.layers.symbols?.files ?? 0) +
    (plan.layers.deepTs?.files ?? 0) +
    (plan.layers.textual?.files ?? 0);

  if (opts.brand) {
    const hits = countByBrandCategory(allChanges);
    const files = filesByBrandCategory(allChanges);
    plan.brand = {
      token: opts.to,
      stringsMode: effectiveStringsMode,
      categories: {
        identifier: { hits: hits.identifier, files: files.identifier },
        envVar: { hits: hits.envVar, files: files.envVar },
        toolName: { hits: hits.toolName, files: files.toolName },
        errorClass: { hits: hits.errorClass, files: files.errorClass },
        header: { hits: hits.header, files: files.header },
        other: { hits: hits.other, files: files.other },
      },
    };
  }

  return { plan, changes: allChanges, warnings };
}

/**
 * Write plan + diff artifacts to `.forkctl/` without following symlinks or
 * overwriting hardlinked targets (82a0d56d). Records `plan.diffPath` before
 * serializing `rename-plan.json` so the on-disk plan matches the returned object (86240058).
 */
export async function writePlanArtifacts(
  repoRoot: string,
  plan: RenamePlan,
  changes: RenameChange[],
): Promise<{ planPath: string; diffPath: string }> {
  const diffRel = ".forkctl/rename-plan.diff";
  plan.diffPath = diffRel;
  const planPath = await writeSafeArtifactFile(
    repoRoot,
    [".forkctl"],
    "rename-plan.json",
    JSON.stringify(plan, null, 2) + "\n",
  );
  const diffPath = await writeSafeArtifactFile(
    repoRoot,
    [".forkctl"],
    "rename-plan.diff",
    renderDiff(plan, changes),
  );
  return { planPath, diffPath };
}

function renderDiff(plan: RenamePlan, changes: RenameChange[]): string {
  const byFile = new Map<string, RenameChange[]>();
  for (const c of changes) {
    if (!byFile.has(c.file)) byFile.set(c.file, []);
    byFile.get(c.file)!.push(c);
  }
  const lines: string[] = [];
  lines.push(`# forkctl rename plan diff`);
  lines.push(`# from: ${plan.from}`);
  lines.push(`# to:   ${plan.to}`);
  lines.push(`# path: ${plan.path}`);
  lines.push(`# total files: ${plan.totalFiles}`);
  if (plan.brand) {
    lines.push("#");
    lines.push(`# brand mode on — strings: ${plan.brand.stringsMode}`);
    const labelPad = 14;
    const pad = (s: string): string => s.padEnd(labelPad);
    for (const [key, label] of [
      ["identifier", "identifiers"],
      ["envVar", "env-vars"],
      ["toolName", "tool-names"],
      ["errorClass", "error-classes"],
      ["header", "headers"],
      ["other", "other"],
    ] as const) {
      const c = plan.brand.categories[key];
      if (c.hits === 0) continue;
      lines.push(`#   ${pad(label)} ${String(c.hits).padStart(4)} hits across ${String(c.files).padStart(3)} file${c.files === 1 ? "" : "s"}`);
    }
  }
  lines.push("");
  const files = Array.from(byFile.keys()).sort();
  for (const file of files) {
    const fileChanges = byFile.get(file)!;
    lines.push(`--- a/${file}`);
    lines.push(`+++ b/${file}`);
    for (const c of fileChanges) {
      const lineHint = c.line ? `L${c.line}` : `(${c.layer})`;
      lines.push(`@@ ${lineHint} ${c.kind} @@`);
      lines.push(`- ${c.before}`);
      lines.push(`+ ${c.after}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}
