import * as path from "node:path";
import { promises as fs } from "node:fs";
import { ForkctlError } from "../lib/errors.js";
import { fail, safe } from "../lib/result.js";
import { buildLogger } from "../lib/logger.js";
import { hashPlanInput } from "../lib/rename/plan.js";
import { runIdentityPass } from "../lib/rename/identity/index.js";
import { runSymbolsPass } from "../lib/rename/symbols.js";
import { runDeepTsPass } from "../lib/rename/deep-ts.js";
import { runTextualPass } from "../lib/rename/textual.js";
import { runPostPass } from "../lib/rename/post.js";
import { gcSnapshots, takeSnapshot } from "../lib/rename/snapshot.js";
import { buildVariantSet } from "../lib/rename/variants.js";
import { buildLanguageManifest, walkRepo } from "../lib/rename/walk.js";
import {
  RenameApplyInputSchema,
  RenamePlanSchema,
  type RenameApplyInput,
  type RenameReceipt,
  type RenameWarning,
} from "../schemas/rename.js";
import type { ToolDescriptor } from "./types.js";

export interface RenameApplyOutput {
  receipt: RenameReceipt;
}

async function exists(p: string): Promise<boolean> {
  try { await fs.access(p); return true; } catch { return false; }
}

export const renameApplyTool: ToolDescriptor<RenameApplyInput, RenameApplyOutput> = {
  name: "forkctl_rename_apply",
  description:
    "Apply a rename plan to the target repo. Takes a snapshot first (git stash or file tree), then executes layers A→B→C→D→E in order, and writes a receipt. Verification and package manager commands require explicit opt-in for trusted checkouts. Rollback available via forkctl_rename_rollback.",
  inputSchema: RenameApplyInputSchema,
  // Not read-only: spawns git (snapshot/stash), rewrites source files in place
  // across layers, may regenerate lockfiles, and writes a receipt. Rewriting and
  // moving existing files in place is a destructive update. Re-applying is not a
  // safe no-op (the `from` token is already gone / plan goes stale), so not
  // idempotent. Local filesystem + local git/npm only — closed world.
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  handler: async (input) => {
    const logger = buildLogger({ defaultLevel: "info", baseFields: { tool: "forkctl_rename_apply" } });
    const repoRoot = path.resolve(input.path);
    if (!(await exists(repoRoot))) {
      return fail(
        new ForkctlError("RENAME_NOT_A_REPO", `path does not exist: ${repoRoot}`, {
          hint: "To fix: pass a valid repository path.",
        }),
      );
    }
    const planAbs = path.isAbsolute(input.plan) ? input.plan : path.join(repoRoot, input.plan);
    if (!(await exists(planAbs))) {
      return fail(
        new ForkctlError("RENAME_PLAN_STALE", `plan file not found: ${planAbs}`, {
          hint: "To fix: run `forkctl rename plan` first to produce a plan.json.",
        }),
      );
    }

    return safe(async (): Promise<RenameApplyOutput> => {
      const startedAt = new Date().toISOString();
      const rawPlan = JSON.parse(await fs.readFile(planAbs, "utf8")) as unknown;
      const parsed = RenamePlanSchema.safeParse(rawPlan);
      if (!parsed.success || !parsed.data.options) {
        throw new ForkctlError("RENAME_PLAN_STALE", "Missing or invalid rename plan options", {
          hint: "Run forkctl rename plan again and review its diff before applying.",
        });
      }
      const plan = parsed.data;
      const options = parsed.data.options;
      const fingerprint = hashPlanInput({
        repoRoot,
        from: plan.from,
        to: plan.to,
        layers: plan.selectedLayers,
        lockfileStrategy: plan.lockfileStrategy,
        ...options,
      });
      if (path.resolve(plan.path) !== repoRoot || fingerprint !== plan.fingerprint) {
        throw new ForkctlError("RENAME_PLAN_STALE", "Rename options or repository path changed", {
          hint: "Regenerate the plan in the target repository before applying.",
        });
      }

      const warnings: RenameWarning[] = [];
      await gcSnapshots(repoRoot).catch(() => undefined);

      // Snapshot.
      logger.info("apply-start", { from: plan.from, to: plan.to, path: repoRoot });
      let snapshot;
      try {
        snapshot = await takeSnapshot(repoRoot);
      } catch (err) {
        if (err instanceof ForkctlError) throw err;
        throw new ForkctlError("RENAME_SNAPSHOT_FAILED", (err as Error).message, {
          hint: "To fix: ensure the repo is readable and writable.",
        });
      }

      const variants = buildVariantSet(plan.from, plan.to);
      const walked = await walkRepo(repoRoot, { exclude: options.exclude });
      const langMan = buildLanguageManifest(walked);

      const perLayer: RenameReceipt["perLayer"] = {};
      const layersApplied: RenameReceipt["layersApplied"] = [];
      const identityFiles = new Set<string>();

      if (plan.selectedLayers.includes("identity")) {
        logger.info("per-layer-start", { layer: "identity" });
        const r = await runIdentityPass({
          allowed: new Set(walked.map(file => file.rel)),
          protectCode: options.preserveComments || options.stringsMode !== "all",
          repoRoot,
          from: plan.from,
          to: plan.to,
          variants,
          apply: true,
        });
        for (const f of r.files) identityFiles.add(f);
        perLayer.identity = r.files.size;
        layersApplied.push("identity");
        logger.info("per-layer-complete", { layer: "identity", files: r.files.size });
      }

      if (plan.selectedLayers.includes("symbols")) {
        logger.info("per-layer-start", { layer: "symbols" });
        const r = await runSymbolsPass({
          repoRoot,
          variants,
          apply: true,
          preserveComments: options.preserveComments,
          stringsMode: options.stringsMode,
          files: walked,
          byLanguage: langMan.byLanguage,
        });
        perLayer.symbols = r.filesChanged.size;
        layersApplied.push("symbols");
        if (!r.available) {
          warnings.push({ code: "RENAME_SYMBOLS_UNAVAILABLE", message: "ast-grep unavailable — symbols pass skipped." });
        }
        for (const w of r.warnings) warnings.push(w);
        logger.info("per-layer-complete", { layer: "symbols", files: r.filesChanged.size });
      }

      // Never add a deep pass that was absent at review time.
      if (options.deepTs !== false && plan.layers.deepTs !== undefined) {
        logger.info("per-layer-start", { layer: "deep-ts" });
        const r = await runDeepTsPass({
          files: walked,
          deepTs: options.deepTs,
          repoRoot,
          variants,
          apply: true,
          logger,
        });
        if (r.ran) {
          perLayer.deepTs = r.filesChanged.size;
          layersApplied.push("deep-ts");
        }
        for (const w of r.warnings) warnings.push(w);
        logger.info("per-layer-complete", {
          layer: "deep-ts",
          files: r.filesChanged.size,
          ran: r.ran,
          ...(r.skipReason ? { skipReason: r.skipReason } : {}),
        });
      }

      if (plan.selectedLayers.includes("textual")) {
        logger.info("per-layer-start", { layer: "textual" });
        const r = await runTextualPass({
          repoRoot,
          variants,
          apply: true,
          files: walked,
          skipFiles: identityFiles,
          preserveHistory: options.preserveHistory,
        });
        perLayer.textual = r.filesChanged.size;
        layersApplied.push("textual");
        for (const w of r.warnings) warnings.push(w);
        logger.info("per-layer-complete", { layer: "textual", files: r.filesChanged.size });
      }

      if (plan.selectedLayers.includes("post")) {
        logger.info("per-layer-start", { layer: "post" });
        if (plan.lockfileStrategy === "regenerate" && !input.regenerateLockfiles) {
          warnings.push({
            code: "RENAME_LOCKFILE_SKIPPED",
            message: "Package managers skipped. Regenerate lockfiles manually in a trusted checkout.",
          });
        }
        const r = await runPostPass({
          repoRoot,
          variants,
          from: plan.from,
          to: plan.to,
          apply: true,
          lockfileStrategy: input.regenerateLockfiles ? plan.lockfileStrategy : "skip",
          runVerify: input.verify === true,
          exclude: options.exclude,
          files: walked,
        });
        const postEntry: NonNullable<RenameReceipt["perLayer"]["post"]> = {
          lockfilesRegenerated: r.lockfilesRegenerated,
          pathsMoved: r.pathsMoved,
        };
        if (r.assetRegenManifestPath !== undefined) postEntry.assetRegenManifest = r.assetRegenManifestPath;
        if (r.verify !== undefined) postEntry.verify = r.verify;
        perLayer.post = postEntry;
        layersApplied.push("post");
        for (const w of r.warnings) warnings.push(w);
        logger.info("per-layer-complete", {
          layer: "post",
          lockfiles: r.lockfilesRegenerated.length,
          moves: r.pathsMoved.length,
        });
      }

      const filesChanged =
        (perLayer.identity ?? 0) +
        (perLayer.symbols ?? 0) +
        (perLayer.deepTs ?? 0) +
        (perLayer.textual ?? 0);

      const receipt: RenameReceipt = {
        path: repoRoot,
        from: plan.from,
        to: plan.to,
        startedAt,
        completedAt: new Date().toISOString(),
        snapshotId: snapshot.id,
        snapshotDir: path.relative(repoRoot, snapshot.dir).split(path.sep).join("/"),
        layersApplied,
        filesChanged,
        perLayer,
        warnings,
      };
      // Persist receipt for audit/rollback.
      const receiptDir = path.join(repoRoot, ".forkctl");
      await fs.mkdir(receiptDir, { recursive: true });
      await fs.writeFile(
        path.join(receiptDir, "rename-receipt.json"),
        JSON.stringify(receipt, null, 2) + "\n",
        "utf8",
      );
      logger.info("apply-complete", { filesChanged, layers: layersApplied.length });
      return { receipt };
    });
  },
};
