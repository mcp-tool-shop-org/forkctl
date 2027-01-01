/**
 * Pass E — post-rename operations.
 *
 * 1. Lockfile regeneration.
 * 2. Path renames (git mv, two-step on case-insensitive FS).
 * 3. Asset regeneration manifest.
 * 4. Verify hook (best-effort; never fails the rename).
 *
 * Idempotent: a second apply on a clean state is a no-op.
 */

import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import type { RenameChange, RenameWarning } from "../../schemas/rename.js";
import type { VariantSet } from "./variants.js";
import { matchAnyGlob, type WalkedFile } from "./walk.js";
import { isAssetNeedingRegen, isLockfile } from "./exclusions.js";
import { runCommand as run } from "./run-command.js";

export interface PostPassOptions {
  repoRoot: string;
  variants: VariantSet;
  from: string;
  to: string;
  apply: boolean;
  lockfileStrategy: "regenerate" | "skip";
  runVerify: boolean;
  files: readonly WalkedFile[];
  exclude?: readonly string[];
}

export interface PostPassResult {
  changes: RenameChange[];
  lockfilesToRegenerate: string[];
  pathsToMove: { from: string; to: string }[];
  assetsToRegen: string[];
  lockfilesRegenerated: string[];
  pathsMoved: { from: string; to: string }[];
  assetRegenManifestPath?: string;
  verify?: { ran: boolean; ok: boolean; output?: string };
  warnings: RenameWarning[];
}

/** Known lockfiles and their regen command. */
const LOCKFILES: { file: string; install: { cmd: string; args: string[] } }[] = [
  { file: "package-lock.json", install: { cmd: "npm", args: ["install", "--package-lock-only", "--ignore-scripts"] } },
  { file: "pnpm-lock.yaml", install: { cmd: "pnpm", args: ["install", "--lockfile-only", "--ignore-scripts"] } },
  { file: "yarn.lock", install: { cmd: "yarn", args: ["install", "--ignore-scripts"] } },
  { file: "Cargo.lock", install: { cmd: "cargo", args: ["generate-lockfile"] } },
  { file: "poetry.lock", install: { cmd: "poetry", args: ["lock", "--no-update"] } },
  { file: "uv.lock", install: { cmd: "uv", args: ["lock"] } },
];

async function fileExists(abs: string): Promise<boolean> {
  try {
    await fs.access(abs);
    return true;
  } catch {
    return false;
  }
}

async function runCommand(
  cwd: string,
  cmd: string,
  args: string[],
  timeoutMs = 120_000,
): Promise<{ ok: boolean; output: string }> {
  const r = await run(cwd, cmd, args, timeoutMs);
  return { ok: r.ok, output: (r.stdout + "\n" + r.stderr).trim() };
}

/**
 * Detect paths (files + directories) whose name contains any variant of `from`.
 * Returns proposed moves (from → to).
 */
async function detectPathMoves(opts: PostPassOptions): Promise<{ from: string; to: string }[]> {
  // A directory move would also move excluded children. Only move a whole
  // directory when all its descendants belong to the walk.
  const included = new Set(opts.files.map(f => f.rel));
  const dirs = new Set<string>();
  for (const file of included) {
    let dir = path.posix.dirname(file);
    while (dir !== "." && !dirs.has(dir)) {
      dirs.add(dir);
      dir = path.posix.dirname(dir);
    }
  }
  const moves: { from: string; to: string }[] = [];
  async function visit(dir: string, parts: string[]): Promise<boolean> {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    let complete = true;
    for (const entry of entries) {
      const childParts = [...parts, entry.name];
      const rel = childParts.join("/");
      const start = moves.length;
      const eligible = entry.isDirectory()
        ? dirs.has(rel) && await visit(path.join(dir, entry.name), childParts)
        : entry.isFile() && included.has(rel);
      if (!eligible) {
        complete = false;
        continue;
      }
      const replaced = renamePathSegment(entry.name, opts.variants);
      const to = [...parts, replaced].join("/");
      if (replaced === entry.name || isLockfile(rel) || matchAnyGlob(opts.exclude ?? [], to)) continue;
      moves.splice(start, moves.length - start, { from: rel, to });
    }
    return complete;
  }
  await visit(opts.repoRoot, []);
  return moves;
}

function renamePathSegment(segment: string, variants: VariantSet): string {
  let next = segment;
  for (const v of Object.values(variants)) {
    if (!v.enabled) continue;
    if (!next.includes(v.from)) continue;
    // Word-boundary-ish: require non-alphanumeric on either side or the ends.
    const re = new RegExp(`(^|[^A-Za-z0-9_])${escape(v.from)}(?=[^A-Za-z0-9_]|$)`, "g");
    next = next.replace(re, (_m, pre: string) => `${pre}${v.to}`);
  }
  return next;
}

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function isGitRepo(root: string): Promise<boolean> {
  return fileExists(path.join(root, ".git"));
}

async function performMove(root: string, from: string, to: string, gitAvailable: boolean): Promise<{ ok: boolean; error?: string }> {
  const move = async (src: string, dst: string) => {
    if (gitAvailable) {
      const r = await runCommand(root, "git", ["mv", "--", src, dst]);
      if (!r.ok) throw new Error(r.output || "git mv failed");
    } else {
      await fs.rename(path.join(root, src), path.join(root, dst));
    }
  };
  try {
    const caseOnly = from.toLowerCase() === to.toLowerCase();
    // Enumerate exact names to distinguish a case-insensitive alias from a
    // distinct destination on case-sensitive filesystems.
    const siblings = await fs.readdir(path.join(root, path.posix.dirname(from)));
    if (siblings.includes(path.posix.basename(to)) || (!caseOnly && await fileExists(path.join(root, to)))) {
      throw new Error(`Destination already exists: ${to}`);
    }
    if (!caseOnly) {
      await move(from, to);
    } else {
      const tmp = path.posix.join(path.posix.dirname(from), `.forkctl-${randomUUID()}.tmp`);
      await move(from, tmp);
      try {
        await move(tmp, to);
      } catch (err) {
        try {
          await move(tmp, from);
        } catch {
          throw new Error(`Move and recovery failed. Restore ${tmp} to ${from}.`);
        }
        throw err;
      }
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export async function runPostPass(opts: PostPassOptions): Promise<PostPassResult> {
  const warnings: RenameWarning[] = [];
  const changes: RenameChange[] = [];

  // 1) Lockfile detection.
  const lockfilesToRegenerate: string[] = [];
  for (const lf of LOCKFILES) {
    if (opts.files.some(file => file.rel === lf.file)) {
      lockfilesToRegenerate.push(lf.file);
    }
  }

  // 2) Path moves.
  const pathsToMove = await detectPathMoves(opts);

  // 3) Asset regeneration manifest candidates.
  const assetsToRegen = opts.files.filter((f) => isAssetNeedingRegen(f.rel)).map((f) => f.rel);

  // Apply changes only when apply=true.
  const result: PostPassResult = {
    changes,
    lockfilesToRegenerate,
    pathsToMove,
    assetsToRegen,
    lockfilesRegenerated: [],
    pathsMoved: [],
    warnings,
  };

  if (!opts.apply) {
    return result;
  }

  // 2a) Path moves.
  const gitAvailable = await isGitRepo(opts.repoRoot);
  // Sort deepest-first so renaming a child doesn't break a parent path rename.
  pathsToMove.sort((a, b) => b.from.split("/").length - a.from.split("/").length);
  for (const m of pathsToMove) {
    const r = await performMove(opts.repoRoot, m.from, m.to, gitAvailable);
    if (r.ok) {
      result.pathsMoved.push(m);
      changes.push({ file: m.from, layer: "post", kind: "path:rename", before: m.from, after: m.to });
    } else {
      warnings.push({ code: "RENAME_PATH_MOVE_FAILED", message: r.error ?? "move failed", file: m.from });
    }
  }

  // 1a) Lockfile regeneration.
  if (opts.lockfileStrategy === "regenerate") {
    for (const lf of LOCKFILES) {
      if (!lockfilesToRegenerate.includes(lf.file)) continue;
      const abs = path.join(opts.repoRoot, lf.file);
      const backup = `${abs}.forkctl-${randomUUID()}.bak`;
      try {
        // Keep the current lock in place for incremental package managers.
        await fs.copyFile(abs, backup, fs.constants.COPYFILE_EXCL);
      } catch {
        warnings.push({ code: "RENAME_LOCKFILE_REGEN_FAILED", message: "Could not back up lockfile", file: lf.file });
        continue;
      }
      try {
        const r = await runCommand(opts.repoRoot, lf.install.cmd, lf.install.args, 180_000);
        if (!r.ok || !(await fs.lstat(abs)).isFile()) throw new Error(r.output || `${lf.install.cmd} failed`);
      } catch (err) {
        let message = (err as Error).message;
        try {
          await fs.rename(backup, abs);
        } catch {
          message += `. Restore the original from ${path.basename(backup)}.`;
        }
        warnings.push({ code: "RENAME_LOCKFILE_REGEN_FAILED", message, file: lf.file });
        continue;
      }
      await fs.unlink(backup).catch(() => {
        warnings.push({ code: "RENAME_BACKUP_RETAINED", message: "Remove the temporary backup", file: path.basename(backup) });
      });
      result.lockfilesRegenerated.push(lf.file);
      changes.push({ file: lf.file, layer: "post", kind: "lockfile:regenerate", before: "stale", after: "regenerated" });
    }
  }

  // 3a) Asset regen manifest.
  if (assetsToRegen.length > 0) {
    const manifestDir = path.join(opts.repoRoot, ".forkctl");
    await fs.mkdir(manifestDir, { recursive: true });
    const manifestPath = path.join(manifestDir, "asset-regen.json");
    const manifest = {
      generatedAt: new Date().toISOString(),
      from: opts.from,
      to: opts.to,
      note: "These assets were NOT modified by `forkctl rename`. Regenerate manually with your design pipeline.",
      assets: assetsToRegen,
    };
    await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
    result.assetRegenManifestPath = path.relative(opts.repoRoot, manifestPath).split(path.sep).join("/");
    changes.push({ file: result.assetRegenManifestPath, layer: "post", kind: "asset:manifest", before: "<none>", after: `${assetsToRegen.length} assets listed` });
  }

  // 4) Verify hook.
  if (opts.runVerify) {
    const verify = await detectAndRunVerify(opts.repoRoot);
    if (verify) result.verify = verify;
  }

  return result;
}

async function detectAndRunVerify(root: string): Promise<{ ran: boolean; ok: boolean; output?: string } | undefined> {
  // npm run verify if package.json has it.
  const pkgPath = path.join(root, "package.json");
  if (await fileExists(pkgPath)) {
    try {
      const pkg = JSON.parse(await fs.readFile(pkgPath, "utf8")) as { scripts?: Record<string, string> };
      if (pkg.scripts && pkg.scripts.verify) {
        const r = await runCommand(root, "npm", ["run", "verify"], 240_000);
        return { ran: true, ok: r.ok, output: r.output.slice(0, 8192) };
      }
    } catch { /* fall through */ }
  }
  // Makefile with `verify` target.
  const makefile = path.join(root, "Makefile");
  if (await fileExists(makefile)) {
    const content = await fs.readFile(makefile, "utf8").catch(() => "");
    if (/^verify\s*:/m.test(content)) {
      const r = await runCommand(root, "make", ["verify"], 240_000);
      return { ran: true, ok: r.ok, output: r.output.slice(0, 8192) };
    }
  }
  // Cargo check if Cargo.toml present.
  if (await fileExists(path.join(root, "Cargo.toml"))) {
    const r = await runCommand(root, "cargo", ["check"], 240_000);
    return { ran: true, ok: r.ok, output: r.output.slice(0, 8192) };
  }
  return undefined;
}
