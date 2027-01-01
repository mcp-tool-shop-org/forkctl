import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { z } from "zod";
import { TOOLS } from "../src/tools/registry.js";
import { toolInputJsonSchema } from "../src/tools/json-schema.js";

function objects(node: unknown, out: Record<string, unknown>[] = []): Record<string, unknown>[] {
  if (Array.isArray(node)) node.forEach((n) => objects(n, out));
  else if (node && typeof node === "object") {
    const o = node as Record<string, unknown>;
    if (o.type === "object") out.push(o);
    Object.values(o).forEach((v) => objects(v, out));
  }
  return out;
}

describe("tool input JSON Schema", () => {
  it("every tool's input, and every nested object, refuses extra keys (the zod 3 contract)", () => {
    expect(TOOLS.length).toBeGreaterThan(0);
    for (const t of TOOLS) {
      const found = objects(toolInputJsonSchema(t.inputSchema));
      expect(found.length, t.name).toBeGreaterThan(0);
      for (const o of found) expect(o.additionalProperties, t.name).toBe(false);
    }
  });

  it("documents every input field and rejects unexpected keys at runtime", () => {
    for (const tool of TOOLS) {
      for (const object of objects(toolInputJsonSchema(tool.inputSchema))) {
        const fields = object.properties as Record<string, { description?: string }>;
        for (const [name, field] of Object.entries(fields)) {
          expect(field.description?.trim(), tool.name + "." + name).toBeTruthy();
        }
      }
      const result = tool.inputSchema.safeParse({ misspelled: true });
      expect(result.success, tool.name).toBe(false);
      if (!result.success) {
        expect(result.error.issues.some(issue => issue.code === "unrecognized_keys"), tool.name).toBe(true);
      }
    }
  });

  it("rejects extra keys even alongside valid inputs", () => {
    const tool = TOOLS.find(t => t.name === "forkctl_audit_log")!;
    fc.assert(fc.property(fc.string(), fc.jsonValue(), (key, value) => {
      const result = tool.inputSchema.safeParse({ limit: 5, ["extra_" + key]: value });
      expect(result.success).toBe(false);
    }));
  });

  it("also refuses unknown nested drift fields", () => {
    const tool = TOOLS.find(t => t.name === "forkctl_emit_handoff")!;
    const finding = { code: "STALE_REF", severity: "low", message: "Old name" };
    const parse = (entry: object) => tool.inputSchema.safeParse({ destination: "org/copy", driftFindings: [entry] });
    expect(parse(finding).success).toBe(true);
    expect(parse({ ...finding, extra: true }).success).toBe(false);
  });

  it("leaves an explicit additionalProperties alone", () => {
    const s = toolInputJsonSchema(z.object({ a: z.string() }).catchall(z.number()));
    expect(s.additionalProperties).toEqual({ type: "number" });
  });

  it("targets draft-7", () => {
    expect(String(toolInputJsonSchema(z.object({})).$schema)).toContain("draft-07");
  });
});
