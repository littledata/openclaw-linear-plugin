import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

/** Prompt templates used by the interactive Linear project planner. */
export interface PlannerPrompts {
  system: string;
  interview: string;
  audit_prompt: string;
  welcome: string;
  review: string;
}

const DEFAULT_PLANNER_PROMPTS: PlannerPrompts = {
  system:
    "You are a product planning specialist. Interview the user about features and create Linear issues.",
  interview:
    "Project: {{projectName}}\n\nPlan:\n{{planSnapshot}}\n\nUser said: {{userMessage}}\n\nContinue planning.",
  audit_prompt: "Run audit_plan for {{projectName}}.",
  welcome:
    'Entering planning mode for **{{projectName}}**. What are the main feature areas?',
  review:
    "Plan for {{projectName}} passed checks. {{reviewModel}} recommends:\n{{crossModelFeedback}}\n\nReview and suggest changes, then invite the user to approve.",
};

/** Resolve the configured prompt file or the packaged prompts.yaml sidecar. */
export function resolvePromptsPath(
  pluginConfig?: Record<string, unknown>,
): string {
  const customPath = pluginConfig?.promptsPath as string | undefined;
  if (customPath) {
    return customPath.startsWith("~")
      ? customPath.replace("~", process.env.HOME ?? "")
      : customPath;
  }
  const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");
  return join(pluginRoot, "prompts.yaml");
}

/** Load the raw packaged or configured prompt YAML, returning null on failure. */
export function loadRawPromptYaml(
  pluginConfig?: Record<string, unknown>,
): Record<string, any> | null {
  try {
    return parseYaml(
      readFileSync(resolvePromptsPath(pluginConfig), "utf-8"),
    ) as Record<string, any>;
  } catch {
    return null;
  }
}

/** Resolve planner prompts with field-level fallback to built-in defaults. */
export function loadPlannerPrompts(
  pluginConfig?: Record<string, unknown>,
): PlannerPrompts {
  const planner = loadRawPromptYaml(pluginConfig)?.planner;
  return {
    system: planner?.system ?? DEFAULT_PLANNER_PROMPTS.system,
    interview: planner?.interview ?? DEFAULT_PLANNER_PROMPTS.interview,
    audit_prompt: planner?.audit_prompt ?? DEFAULT_PLANNER_PROMPTS.audit_prompt,
    welcome: planner?.welcome ?? DEFAULT_PLANNER_PROMPTS.welcome,
    review: planner?.review ?? DEFAULT_PLANNER_PROMPTS.review,
  };
}
