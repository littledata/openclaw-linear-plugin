/**
 * install-skills.ts — install tonone skills into the OpenClaw workspace skills
 * dir so provisioned agents resolve them by name.
 *
 * tonone skills live at `team/<agent>/skills/<skill>/SKILL.md` in the source
 * checkout. Their bodies are harness-agnostic prose (kept verbatim), but the
 * frontmatter carries Claude-Code-isms (`allowed-tools`, `version`, `author`)
 * that don't belong in an OpenClaw skill. We rewrite the frontmatter down to
 * `name` + `description` and copy the rest of the skill directory as-is.
 * OpenClaw discovers skills recursively under the workspace `skills/` dir by
 * their frontmatter `name`.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
/**
 * Resolve the default Tonone skill install root for an OpenClaw workspace.
 * @param workspace - active profile workspace; falls back to the legacy coding workspace
 * @returns `<workspace>/skills/tonone`
 */
export function defaultSkillsInstallDir(workspace) {
    return join(workspace ?? join(homedir(), ".openclaw", "workspace-coding"), "skills", "tonone");
}
/** Locate skills shipped inside this npm package in source and compiled layouts. */
export function defaultBundledSkillsDir() {
    const here = dirname(fileURLToPath(import.meta.url));
    const candidates = [
        resolve(here, "../../../agent-skills"),
        resolve(here, "../../agent-skills"),
    ];
    return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
}
/**
 * Parse a leading YAML frontmatter block (`--- ... ---`) into flat string
 * key/values plus the remaining body. Only scalar single-line values are read
 * (sufficient for tonone `name`/`description`/`model`); block scalars are
 * ignored. No YAML dependency required.
 * @param raw - the raw file contents
 * @returns the parsed frontmatter map and the body after the block
 */
export function parseFrontmatter(raw) {
    const match = /^---\n([\s\S]*?)\n---\n?/.exec(raw);
    if (!match)
        return { frontmatter: {}, body: raw };
    const frontmatter = {};
    for (const line of match[1].split("\n")) {
        const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
        if (!kv)
            continue;
        let value = kv[2].trim();
        if ((value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
        }
        frontmatter[kv[1]] = value;
    }
    return { frontmatter, body: raw.slice(match[0].length) };
}
/** Rebuild a minimal OpenClaw SKILL.md keeping only name + description. */
function normalizeSkillMarkdown(raw, fallbackName) {
    const { frontmatter, body } = parseFrontmatter(raw);
    const name = frontmatter.name || fallbackName;
    const description = frontmatter.description || "";
    const fm = [`name: ${name}`, description ? `description: ${description}` : ""]
        .filter(Boolean)
        .join("\n");
    return `---\n${fm}\n---\n${body.startsWith("\n") ? body : `\n${body}`}`;
}
/**
 * Read a tonone agent persona (`team/<agent>/agents/<agent>.md`). Returns null
 * when absent.
 * @param sourceDir - the tonone repo checkout root
 * @param tononeAgent - the source agent directory name
 * @returns the persona name/description/body, or null
 */
export function readPersona(sourceDir, tononeAgent) {
    const file = join(sourceDir, "team", tononeAgent, "agents", `${tononeAgent}.md`);
    if (!existsSync(file))
        return null;
    const { frontmatter, body } = parseFrontmatter(readFileSync(file, "utf8"));
    return {
        name: frontmatter.name || tononeAgent,
        description: frontmatter.description || "",
        body: body.trim(),
    };
}
/**
 * Install the skills required by a roster into the workspace skills dir and
 * collect each agent's persona.
 *
 * Idempotent: each skill dir is replaced fresh so a re-provision picks up
 * upstream changes. The skill directory is copied verbatim (supporting files
 * included) except SKILL.md, whose frontmatter is normalized.
 * @param sourceDir - the tonone repo checkout root
 * @param roster - the resolved roster to install skills for
 * @param installDir - target skills dir (default `<workspace>/skills/tonone`)
 * @param logger - optional progress logger
 * @param bundledSkillsDir - package directory containing bundled skills
 * @returns installed/missing skill names + personas per tonone agent
 */
export function installSkills(sourceDir, roster, installDir = defaultSkillsInstallDir(), logger, bundledSkillsDir = defaultBundledSkillsDir()) {
    mkdirSync(installDir, { recursive: true });
    const installed = [];
    const missing = [];
    const personas = {};
    const seen = new Set();
    for (const agent of roster) {
        if (agent.source !== "bundled" && !personas[agent.tononeAgent]) {
            const persona = readPersona(sourceDir, agent.tononeAgent);
            if (persona)
                personas[agent.tononeAgent] = persona;
        }
        for (const skill of agent.skills) {
            if (seen.has(skill))
                continue;
            seen.add(skill);
            const primarySkillDir = agent.source === "bundled"
                ? join(bundledSkillsDir, skill)
                : join(sourceDir, "team", agent.tononeAgent, "skills", skill);
            const sharedTononeSkillDir = join(sourceDir, "skills", skill);
            // Package-owned skills win over Tonone's copy of the same name. This lets
            // Apex receive `grill-me` without forking its upstream persona, and lets
            // the package pin local policy (e.g. `apex-review` approval rules) so a
            // re-provision installs it instead of the upstream Tonone version.
            const bundledSkillDir = join(bundledSkillsDir, skill);
            const srcSkillDir = [bundledSkillDir, primarySkillDir, sharedTononeSkillDir]
                .find((candidate) => existsSync(join(candidate, "SKILL.md")))
                ?? bundledSkillDir;
            const srcSkillMd = join(srcSkillDir, "SKILL.md");
            if (!existsSync(srcSkillMd)) {
                missing.push(skill);
                logger?.warn(`[provision] skill not found in source or bundle: ${agent.tononeAgent}/${skill}`);
                continue;
            }
            const destSkillDir = join(installDir, skill);
            rmSync(destSkillDir, { recursive: true, force: true });
            // Copy supporting files, then overwrite SKILL.md with the normalized form.
            cpSync(srcSkillDir, destSkillDir, { recursive: true });
            writeFileSync(join(destSkillDir, "SKILL.md"), normalizeSkillMarkdown(readFileSync(srcSkillMd, "utf8"), skill), "utf8");
            installed.push(skill);
        }
    }
    logger?.info(`[provision] installed ${installed.length} skill(s) into ${installDir}` +
        (missing.length ? `; ${missing.length} missing` : ""));
    return { installed, missing, personas };
}
/** List skill names already present in an install dir (for status/inspection). */
export function listInstalledSkills(installDir = defaultSkillsInstallDir()) {
    if (!existsSync(installDir))
        return [];
    return readdirSync(installDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && existsSync(join(installDir, d.name, "SKILL.md")))
        .map((d) => d.name);
}
