import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  applyCodingWorkspaceProfile,
  CODING_AGENTS_MD,
  CODING_TOOLS_MD,
} from "./workspace-profile.js";

describe("applyCodingWorkspaceProfile", () => {
  it("removes generic bootstrap context and writes the lean profile for every agent", () => {
    const root = mkdtempSync(join(tmpdir(), "coding-workspace-"));
    writeFileSync(join(root, "SOUL.md"), "generic persona");

    const result = applyCodingWorkspaceProfile(root, ["apex", "spine"]);

    expect(result.roots).toEqual([root, join(root, "apex"), join(root, "spine")]);
    expect(result.removed).toContain(join(root, "SOUL.md"));
    for (const workspace of result.roots) {
      expect(readFileSync(join(workspace, "AGENTS.md"), "utf8")).toBe(CODING_AGENTS_MD);
      expect(readFileSync(join(workspace, "TOOLS.md"), "utf8")).toBe(CODING_TOOLS_MD);
    }
  });

  it("is idempotent when the profile is already current", () => {
    const root = mkdtempSync(join(tmpdir(), "coding-workspace-"));
    applyCodingWorkspaceProfile(root, ["apex"]);

    const second = applyCodingWorkspaceProfile(root, ["apex"]);

    expect(second.removed).toEqual([]);
    expect(second.written).toEqual([]);
  });
});
