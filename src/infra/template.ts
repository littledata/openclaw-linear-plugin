/**
 * template.ts — Shared template renderer for {{key}} interpolation.
 *
 * Used by planner and orchestrator prompts for context interpolation.
 */

/**
 * Replaces all {{key}} occurrences in `template` with corresponding values
 * from `vars`. Missing keys are replaced with empty string.
 */
export function renderTemplate(template: string, vars: Record<string, string>): string {
  let result = template;
  for (const [key, value] of Object.entries(vars)) {
    result = result.replaceAll(`{{${key}}}`, value ?? "");
  }
  return result;
}
