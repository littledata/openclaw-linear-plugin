import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
const DEFAULT_PLANNER_PROMPTS = {
    system: "You are a product planning specialist. Interview the user about features and create Linear issues.",
    interview: "Project: {{projectName}}\n\nPlan:\n{{planSnapshot}}\n\nUser said: {{userMessage}}\n\nContinue planning.",
    audit_prompt: "Run audit_plan for {{projectName}}.",
    welcome: 'Entering planning mode for **{{projectName}}**. What are the main feature areas?',
    review: "Plan for {{projectName}} passed checks. {{reviewModel}} recommends:\n{{crossModelFeedback}}\n\nReview and suggest changes, then invite the user to approve.",
};
/** Resolve the configured prompt file or the packaged prompts.yaml sidecar. */
export function resolvePromptsPath(pluginConfig) {
    const customPath = pluginConfig?.promptsPath;
    if (customPath) {
        return customPath.startsWith("~")
            ? customPath.replace("~", process.env.HOME ?? "")
            : customPath;
    }
    const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");
    return join(pluginRoot, "prompts.yaml");
}
/** Load the raw packaged or configured prompt YAML, returning null on failure. */
export function loadRawPromptYaml(pluginConfig) {
    try {
        return parseYaml(readFileSync(resolvePromptsPath(pluginConfig), "utf-8"));
    }
    catch {
        return null;
    }
}
/** Resolve planner prompts with field-level fallback to built-in defaults. */
export function loadPlannerPrompts(pluginConfig) {
    const planner = loadRawPromptYaml(pluginConfig)?.planner;
    return {
        system: planner?.system ?? DEFAULT_PLANNER_PROMPTS.system,
        interview: planner?.interview ?? DEFAULT_PLANNER_PROMPTS.interview,
        audit_prompt: planner?.audit_prompt ?? DEFAULT_PLANNER_PROMPTS.audit_prompt,
        welcome: planner?.welcome ?? DEFAULT_PLANNER_PROMPTS.welcome,
        review: planner?.review ?? DEFAULT_PLANNER_PROMPTS.review,
    };
}
