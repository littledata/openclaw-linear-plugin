/**
 * Build the structural project context injected into agent prompts.
 * Repository-specific conventions remain in CLAUDE.md and AGENTS.md.
 */
export function buildProjectContext(
  pluginConfig?: Record<string, unknown>,
): string {
  if (!pluginConfig) return "";

  const lines: string[] = [];
  const projectName = pluginConfig.projectName as string | undefined;
  if (projectName) lines.push(`Project: ${projectName}`);

  const repos = pluginConfig.repos as Record<string, string> | undefined;
  const baseRepo = pluginConfig.codexBaseRepo as string | undefined;
  if (repos && Object.keys(repos).length > 0) {
    lines.push(
      `Repos: ${Object.entries(repos)
        .map(([name, path]) => `${name} (${path})`)
        .join(", ")}`,
    );
  } else if (baseRepo) {
    lines.push(`Repo: ${baseRepo}`);
  }

  return lines.length > 0 ? `## Project Context\n${lines.join("\n")}` : "";
}
