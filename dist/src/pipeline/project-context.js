/**
 * Build the structural project context injected into agent prompts.
 * Repository-specific conventions remain in CLAUDE.md and AGENTS.md.
 */
export function buildProjectContext(pluginConfig) {
    if (!pluginConfig)
        return "";
    const lines = [];
    const projectName = pluginConfig.projectName;
    if (projectName)
        lines.push(`Project: ${projectName}`);
    const repos = pluginConfig.repos;
    const baseRepo = pluginConfig.codexBaseRepo;
    if (repos && Object.keys(repos).length > 0) {
        lines.push(`Repos: ${Object.entries(repos)
            .map(([name, path]) => `${name} (${path})`)
            .join(", ")}`);
    }
    else if (baseRepo) {
        lines.push(`Repo: ${baseRepo}`);
    }
    return lines.length > 0 ? `## Project Context\n${lines.join("\n")}` : "";
}
