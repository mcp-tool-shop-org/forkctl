import * as path from "node:path";
import { walkRepo } from "../walk.js";
import type { IdentityEditorContext } from "./types.js";

/**
 * Collect repository files matching `predicate` (POSIX relative path).
 * Uses the pre-walked `ctx.allowed` set in-memory with zero directory reads
 * when provided; falls back to a single `walkRepo` pass otherwise.
 */
export async function findIdentityFiles(
  ctx: IdentityEditorContext,
  predicate: (rel: string) => boolean,
): Promise<string[]> {
  const rels: Iterable<string> = ctx.allowed
    ? ctx.allowed
    : (await walkRepo(ctx.repoRoot)).map((f) => f.rel);
  const out: string[] = [];
  for (const rel of rels) {
    if (predicate(rel)) {
      out.push(path.join(ctx.repoRoot, rel));
    }
  }
  return out;
}

/** Build a predicate matching files with the exact basename `filename`. */
export function matchesFilename(filename: string): (rel: string) => boolean {
  return (rel: string) => {
    const slash = rel.lastIndexOf("/");
    const base = slash === -1 ? rel : rel.slice(slash + 1);
    return base === filename;
  };
}
