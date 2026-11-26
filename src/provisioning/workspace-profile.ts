/**
 * Maintain the intentionally small OpenClaw workspace used by coding agents.
 * Dynamic role, issue and container context comes from the plugin at run time;
 * these files only define the stable capability boundary.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const OBSOLETE_BOOTSTRAP_FILES = [
  "BOOTSTRAP.md",
  "SOUL.md",
  "IDENTITY.md",
  "USER.md",
  "HEARTBEAT.md",
  "MEMORY.md",
] as const;

export const CODING_AGENTS_MD = `# Littledata coding profile

The openclaw-linear plugin injects the current Linear ticket, role, workflow,
repository and container contract into every coding run. Treat that injected
context and repository-local AGENTS.md files as authoritative.

- Work only in the ticket container through container_* tools.
- Start with container_snapshot instead of repeating git/PR discovery calls.
- Batch related edits into one patch and use container_validate once after edits.
- Do not perform identity onboarding, personal memory, heartbeats, email,
  calendar, camera, home-automation or unrelated company operations.
`;

export const CODING_TOOLS_MD = `# Coding container capabilities

Available through container_* tools:

- Node.js 22, npm and Corepack
- git, GitHub CLI (gh), ripgrep (rg), jq and curl
- Python 3 and CocoIndex code search (ccc)
- the repository's declared package manager and scripts

Ruby, pnpm and the CircleCI CLI are not guaranteed. Inspect package.json and
lockfiles through container_snapshot; do not probe for unrelated runtimes.
`;

export interface WorkspaceProfileResult {
  roots: string[];
  removed: string[];
  written: string[];
}

function writeIfChanged(path: string, content: string): boolean {
  if (existsSync(path) && readFileSync(path, "utf8") === content) return false;
  writeFileSync(path, content, "utf8");
  return true;
}

/**
 * Replace generic OpenClaw bootstrap files with a lean coding profile.
 * @param baseWorkspace - configured `agents.defaults.workspace`
 * @param agentIds - provisioned child agent ids whose legacy workspaces should be cleaned
 * @returns the roots touched and files removed/written
 */
export function applyCodingWorkspaceProfile(
  baseWorkspace: string,
  agentIds: string[],
): WorkspaceProfileResult {
  const roots = [baseWorkspace, ...agentIds.map((id) => join(baseWorkspace, id))];
  const removed: string[] = [];
  const written: string[] = [];

  for (const root of roots) {
    mkdirSync(root, { recursive: true });
    for (const file of OBSOLETE_BOOTSTRAP_FILES) {
      const path = join(root, file);
      if (!existsSync(path)) continue;
      rmSync(path, { force: true });
      removed.push(path);
    }
    for (const [file, content] of [
      ["AGENTS.md", CODING_AGENTS_MD],
      ["TOOLS.md", CODING_TOOLS_MD],
    ] as const) {
      const path = join(root, file);
      if (writeIfChanged(path, content)) written.push(path);
    }
  }

  return { roots, removed, written };
}
