import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  loadPlannerPrompts,
  loadRawPromptYaml,
  resolvePromptsPath,
} from "./prompt-config.js";

describe("prompt config", () => {
  it("loads a custom YAML path", () => {
    const dir = mkdtempSync(join(tmpdir(), "linear-prompts-"));
    const path = join(dir, "prompts.yaml");
    writeFileSync(path, "planner:\n  system: custom planner\n", "utf-8");

    expect(resolvePromptsPath({ promptsPath: path })).toBe(path);
    expect(loadRawPromptYaml({ promptsPath: path })?.planner.system).toBe(
      "custom planner",
    );
  });

  it("returns null for an unreadable custom file", () => {
    expect(
      loadRawPromptYaml({ promptsPath: "/missing/openclaw-prompts.yaml" }),
    ).toBeNull();
  });

  it("merges partial planner overrides with defaults", () => {
    const dir = mkdtempSync(join(tmpdir(), "linear-prompts-"));
    const path = join(dir, "prompts.yaml");
    writeFileSync(path, "planner:\n  system: custom planner\n", "utf-8");

    const prompts = loadPlannerPrompts({ promptsPath: path });
    expect(prompts.system).toBe("custom planner");
    expect(prompts.interview).toContain("{{userMessage}}");
    expect(prompts.review).toContain("{{crossModelFeedback}}");
  });
});
