import { promises as fs } from "node:fs";
import * as path from "node:path";
import type { RenameChange } from "../../../schemas/rename.js";
import { findIdentityFiles, matchesFilename } from "./files.js";
import type { IdentityEditor, IdentityEditorContext, IdentityEditorResult } from "./types.js";

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const isGoMod = matchesFilename("go.mod");

export const goModEditor: IdentityEditor = {
  kind: "go.mod",
  async run(ctx: IdentityEditorContext): Promise<IdentityEditorResult[]> {
    const files = await findIdentityFiles(
      ctx,
      (rel) => isGoMod(rel) && !/(^|\/)vendor\//.test(rel),
    );
    const out: IdentityEditorResult[] = [];
    const re = new RegExp(`^(module\\s+)(.*?${escapeRegex(ctx.from)}.*?)$`, "m");
    for (const abs of files) {
      const rel = path.relative(ctx.repoRoot, abs).split(path.sep).join("/");
      if (ctx.allowed && !ctx.allowed.has(rel)) continue;
      let raw: string;
      try {
        raw = await fs.readFile(abs, "utf8");
      } catch {
        continue;
      }
      const m = raw.match(re);
      if (!m) {
        out.push({ changes: [], fileAbs: abs, fileRel: rel });
        continue;
      }
      const oldLine = m[2]!;
      const substRe = new RegExp(`(^|[^A-Za-z0-9_])${escapeRegex(ctx.from)}(?=[^A-Za-z0-9_]|$)`, "g");
      const newLine = oldLine.replace(substRe, (_mm, pre: string) => `${pre}${ctx.to}`);
      if (newLine === oldLine) {
        out.push({ changes: [], fileAbs: abs, fileRel: rel });
        continue;
      }
      const changes: RenameChange[] = [
        { file: rel, layer: "identity", kind: "go.mod:module", before: oldLine, after: newLine },
      ];
      if (ctx.apply) {
        const next = raw.replace(re, `$1${newLine}`);
        await fs.writeFile(abs, next, "utf8");
      }
      out.push({ changes, fileAbs: abs, fileRel: rel });
    }
    return out;
  },
};
