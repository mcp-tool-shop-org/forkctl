/**
 * Snapshot & rollback for rename.
 *
 * git repos  → record pre-HEAD SHA + git stash --include-untracked; rollback
 *              = git reset --hard <pre> + git stash pop (if created).
 * non-git    → tarball of the working tree (minus always-excluded dirs);
 *              rollback = extract tarball over working tree.
 *
 * Snapshots live under `.forkctl/snapshots/rename-<unix-ts>/`.
 * Kept for 7 days; GC runs on every rename invocation.
 */

import { promises as fs } from "node:fs";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { SnapshotIdSchema } from "../../schemas/rename.js";
import { ForkctlError } from "../errors.js";
import { runCommand } from "./run-command.js";

export interface SnapshotResult {
  id: string;
  dir: string;
  mode: "git" | "tar" | "files";
  /** Present for git mode — HEAD SHA at snapshot time. */
  preHead?: string;
  /** Present when a stash was created. */
  stashRef?: string;
  /** Present for tar mode — tarball path. */
  tarball?: string;
}

async function exists(p: string): Promise<boolean> {
  try { await fs.access(p); return true; } catch { return false; }
}

async function isGit(root: string): Promise<boolean> {
  return exists(path.join(root, ".git"));
}

/** Check every component before descending, including on latest and GC paths. */
async function checkedEntry(file: string, kind: "file" | "directory"): Promise<boolean> {
  const stat = await fs.lstat(file).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return undefined;
    throw err;
  });
  if (!stat) return false;
  if (kind === "directory" ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) {
    throw new ForkctlError("RENAME_SNAPSHOT_FAILED", "Invalid snapshot or restore path type");
  }
  return true;
}

function isWithinRoot(canonicalRoot: string, candidate: string): boolean {
  const rel = path.relative(canonicalRoot, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Ensure a directory under `repoRoot` (e.g. `.forkctl` or `.forkctl/snapshots/<id>`)
 * exists with zero symlinks anywhere along the path and resolves strictly inside
 * `repoRoot` (82a0d56d).
 */
export async function ensureSafeArtifactDir(
  repoRoot: string,
  ...segments: string[]
): Promise<string> {
  const canonicalRoot = await fs.realpath(repoRoot);
  let cur = canonicalRoot;
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\")) {
      throw new ForkctlError("INVALID_INPUT", `Unsafe artifact path segment: ${seg}`);
    }
    cur = path.join(cur, seg);
    const st = await fs.lstat(cur).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return undefined;
      throw err;
    });
    if (!st) {
      await fs.mkdir(cur);
    } else if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new ForkctlError(
        "INVALID_INPUT",
        `Refusing to write through symlink or non-directory artifact path: ${path.relative(canonicalRoot, cur)}`,
      );
    }
    const realCur = await fs.realpath(cur);
    if (!isWithinRoot(canonicalRoot, realCur)) {
      throw new ForkctlError(
        "INVALID_INPUT",
        `Artifact directory escapes repository root: ${path.relative(canonicalRoot, cur)}`,
      );
    }
  }
  return cur;
}

/**
 * Write a UTF-8 artifact file inside `.forkctl/...` without following symlinks,
 * overwriting hardlinked targets (nlink > 1), or escaping `repoRoot` (82a0d56d).
 */
export async function writeSafeArtifactFile(
  repoRoot: string,
  dirSegments: string[],
  filename: string,
  content: string,
): Promise<string> {
  if (!filename || filename === "." || filename === ".." || filename.includes("/") || filename.includes("\\")) {
    throw new ForkctlError("INVALID_INPUT", `Unsafe artifact filename: ${filename}`);
  }
  const canonicalRoot = await fs.realpath(repoRoot);
  const safeDir = await ensureSafeArtifactDir(canonicalRoot, ...dirSegments);
  const target = path.join(safeDir, filename);

  const existing = await fs.lstat(target).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return undefined;
    throw err;
  });
  if (existing && (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1)) {
    throw new ForkctlError(
      "INVALID_INPUT",
      `Refusing to overwrite symlink, hardlink, or non-regular artifact file: ${path.relative(canonicalRoot, target)}`,
    );
  }

  const tmp = path.join(safeDir, `.${filename}.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(tmp, content, { encoding: "utf8", flag: "wx" });
    const recheck = await fs.lstat(target).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return undefined;
      throw err;
    });
    if (recheck && (recheck.isSymbolicLink() || !recheck.isFile() || recheck.nlink !== 1)) {
      throw new ForkctlError(
        "INVALID_INPUT",
        `Refusing to overwrite symlink, hardlink, or non-regular artifact file: ${path.relative(canonicalRoot, target)}`,
      );
    }
    await fs.rename(tmp, target);
  } catch (err) {
    await fs.unlink(tmp).catch(() => undefined);
    throw err;
  }

  return path.join(repoRoot, ...dirSegments, filename);
}

async function snapshotBase(root: string): Promise<string> {
  const state = path.join(root, ".forkctl");
  const base = path.join(state, "snapshots");
  if (await checkedEntry(state, "directory")) await checkedEntry(base, "directory");
  return base;
}

const FULL_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function now(): number { return Date.now(); }

export async function takeSnapshot(root: string): Promise<SnapshotResult> {
  const id = `rename-${Math.floor(now() / 1000)}-${Math.random().toString(36).slice(2, 8).padEnd(6, "0")}`;
  const dir = path.join(await snapshotBase(root), id);

  if (await isGit(root)) {
    // Capture the pre-rename HEAD SHA BEFORE we create any on-disk artifacts.
    // We intentionally do NOT `mkdir` the snapshot dir yet: `git stash push
    // --include-untracked` would otherwise sweep the just-created `.forkctl/`
    // tree into the stash (and on Windows with autocrlf, stash fires even for
    // otherwise-clean trees). Hold the SHA in memory, stash, then materialize.
    const sha = await runCommand(root, "git", ["rev-parse", "HEAD"]);
    if (!sha.ok || !FULL_COMMIT.test(sha.stdout.trim())) {
      throw new ForkctlError("RENAME_SNAPSHOT_FAILED", "could not read HEAD", {
        hint: "To fix: ensure the repo has at least one commit before running rename.",
      });
    }
    const preHead = sha.stdout.trim();

    // Do not stash the generated plan, receipts or previous snapshots.
    const stashName = `forkctl-${id}`;
    const stash = await runCommand(root, "git", [
      "stash", "push", "--include-untracked", "-m", stashName, "--", ".", ":(exclude).forkctl",
    ]);
    if (!stash.ok) throw new ForkctlError("RENAME_SNAPSHOT_FAILED", "Could not save git changes");
    let stashRef: string | undefined;
    if (!/No local changes to save/i.test(stash.stdout + stash.stderr)) {
      stashRef = stashName;
      // Apply the stash so the working tree still reflects the uncommitted work
      // we're about to operate on — rollback will re-create state from HEAD
      // plus the stash ref. We keep the stash on the stash list for recovery.
      const applied = await runCommand(root, "git", ["stash", "apply", "--index"]);
      if (!applied.ok) {
        throw new ForkctlError("RENAME_SNAPSHOT_FAILED", "Could not reapply saved changes", {
          hint: `Inspect git status and the stash named ${stashName} before retrying.`,
        });
      }
    }

    // Now that the stash has been taken and re-applied, materialize the
    // snapshot directory and write metadata without following symlinks (82a0d56d).
    await ensureSafeArtifactDir(root, ".forkctl", "snapshots", id);
    await writeSafeArtifactFile(root, [".forkctl", "snapshots", id], "pre-head.txt", preHead + "\n");
    if (stashRef !== undefined) {
      await writeSafeArtifactFile(root, [".forkctl", "snapshots", id], "stash-ref.txt", stashRef + "\n");
    }

    const result: SnapshotResult = { id, dir, mode: "git", preHead };
    if (stashRef !== undefined) result.stashRef = stashRef;
    return result;
  }

  // Non-git: copy a tree under `tree/` — simpler than tar, portable, and
  // makes rollback trivial. Also works offline.
  await ensureSafeArtifactDir(root, ".forkctl", "snapshots", id, "tree");
  const treeDir = path.join(dir, "tree");
  await copyTree(root, treeDir);
  return { id, dir, mode: "files" };
}

async function copyTree(src: string, dst: string): Promise<void> {
  const ignore = new Set(["node_modules", ".git", "target", "dist", "build", "__pycache__", ".venv", "venv", "coverage", ".forkctl"]);
  async function recur(from: string, to: string): Promise<void> {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(from, { withFileTypes: true });
    } catch { return; }
    for (const entry of entries) {
      if (ignore.has(entry.name)) continue;
      const fromP = path.join(from, entry.name);
      const toP = path.join(to, entry.name);
      if (entry.isDirectory()) {
        await fs.mkdir(toP, { recursive: true });
        await recur(fromP, toP);
      } else if (entry.isFile()) {
        await fs.mkdir(path.dirname(toP), { recursive: true });
        await fs.copyFile(fromP, toP);
      }
    }
  }
  await recur(src, dst);
}

export interface RollbackOptions {
  repoRoot: string;
  snapshotId?: string;
}

export interface RollbackResult {
  restoredFrom: string;
  mode: "git" | "files";
}

async function findLatestSnapshot(root: string): Promise<string | null> {
  const dir = await snapshotBase(root);
  if (!(await exists(dir))) return null;
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const candidates = entries.filter((e) => e.isDirectory() && SnapshotIdSchema.safeParse(e.name).success);
  if (candidates.length === 0) return null;
  // Lex sort works because the timestamp prefix is zero-padded.
  candidates.sort((a, b) => (a.name < b.name ? 1 : -1));
  return candidates[0]!.name;
}

export async function rollbackSnapshot(opts: RollbackOptions): Promise<RollbackResult> {
  const snapshotId = opts.snapshotId ?? (await findLatestSnapshot(opts.repoRoot));
  if (!snapshotId || !SnapshotIdSchema.safeParse(snapshotId).success) {
    throw new ForkctlError("RENAME_ROLLBACK_NOT_FOUND", "no rename snapshot to restore", {
      hint: "To fix: pass --snapshot-id or run `rename apply` first.",
    });
  }
  const base = await snapshotBase(opts.repoRoot);
  const snapDir = path.resolve(base, snapshotId);
  if (path.dirname(snapDir) !== path.resolve(base) || !(await checkedEntry(snapDir, "directory"))) {
    throw new ForkctlError("RENAME_ROLLBACK_NOT_FOUND", `snapshot ${snapshotId} not found`, {
      hint: "To fix: check .forkctl/snapshots/ for available IDs.",
    });
  }

  const preHeadPath = path.join(snapDir, "pre-head.txt");
  if (await checkedEntry(preHeadPath, "file")) {
    const preHead = (await fs.readFile(preHeadPath, "utf8")).trim();
    if (!FULL_COMMIT.test(preHead) || !(await isGit(opts.repoRoot))) {
      throw new ForkctlError("RENAME_SNAPSHOT_FAILED", "Invalid git snapshot");
    }
    const stashRefPath = path.join(snapDir, "stash-ref.txt");
    let stash: string | undefined;
    if (await checkedEntry(stashRefPath, "file")) {
      const ref = (await fs.readFile(stashRefPath, "utf8")).trim();
      if (ref !== `forkctl-${snapshotId}`) {
        throw new ForkctlError("RENAME_SNAPSHOT_FAILED", "Invalid stash metadata");
      }
      const list = await runCommand(opts.repoRoot, "git", ["stash", "list"]);
      const line = list.stdout.split(/\r?\n/).find(l => l.endsWith(": " + ref));
      stash = line?.match(/^(stash@\{\d+\}):/)?.[1];
      if (!list.ok || !stash) {
        throw new ForkctlError("RENAME_SNAPSHOT_FAILED", "Snapshot stash is missing");
      }
    }
    const r = await runCommand(opts.repoRoot, "git", ["reset", "--hard", preHead, "--"]);
    if (!r.ok) {
      throw new ForkctlError("RENAME_APPLY_FAILED", `git reset --hard failed: ${r.stderr.slice(0, 400)}`, {
        hint: "To fix: check for uncommitted work that git refuses to discard.",
      });
    }
    if (stash) {
      const restored = await runCommand(opts.repoRoot, "git", ["stash", "pop", stash]);
      if (!restored.ok) {
        throw new ForkctlError("RENAME_APPLY_FAILED", "Could not restore the snapshot stash", {
          hint: "Inspect git status and git stash list before retrying.",
        });
      }
    }
    return { restoredFrom: snapshotId, mode: "git" };
  }

  // File-based restore overlays the captured tree and leaves new files alone.
  const treeDir = path.join(snapDir, "tree");
  if (!(await checkedEntry(treeDir, "directory"))) {
    throw new ForkctlError("RENAME_ROLLBACK_NOT_FOUND", "snapshot has no tree/ directory", {
      hint: "To fix: the snapshot is malformed; restore from another snapshot.",
    });
  }
  await restoreTree(treeDir, opts.repoRoot);
  return { restoredFrom: snapshotId, mode: "files" };
}

async function restoreTree(src: string, dst: string): Promise<void> {
  async function recur(from: string, to: string): Promise<void> {
    const entries = await fs.readdir(from, { withFileTypes: true });
    for (const entry of entries) {
      if ([".git", ".forkctl"].includes(entry.name.toLowerCase())) continue;
      const fromP = path.join(from, entry.name);
      const toP = path.join(to, entry.name);
      if (entry.isDirectory()) {
        if (!(await checkedEntry(toP, "directory"))) await fs.mkdir(toP);
        await recur(fromP, toP);
      } else if (entry.isFile()) {
        await checkedEntry(toP, "file");
        await fs.copyFile(fromP, toP);
      }
    }
  }
  await recur(src, dst);
}

/** Delete snapshots older than 7 days. Best-effort; silent on failure. */
export async function gcSnapshots(root: string, maxAgeMs = 7 * 24 * 60 * 60 * 1000): Promise<void> {
  const dir = await snapshotBase(root);
  if (!(await exists(dir))) return;
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch { return; }
  const cutoff = now() - maxAgeMs;
  for (const entry of entries) {
    if (!entry.isDirectory() || !SnapshotIdSchema.safeParse(entry.name).success) continue;
    const ts = parseInt(entry.name.split("-")[1] ?? "0", 10) * 1000;
    if (ts && ts < cutoff) {
      try {
        await fs.rm(path.join(dir, entry.name), { recursive: true, force: true });
      } catch { /* ignore */ }
    }
  }
}
