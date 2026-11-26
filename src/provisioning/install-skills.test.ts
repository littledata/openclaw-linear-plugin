import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultSkillsInstallDir,
  parseFrontmatter,
  installSkills,
  listInstalledSkills,
  readPersona,
} from "./install-skills.js";
import type { RosterAgent } from "./agent-roster.js";

describe("parseFrontmatter", () => {
  it("extracts scalar keys and strips the block", () => {
    const { frontmatter, body } = parseFrontmatter(
      "---\nname: apex-plan\ndescription: Plan a project\nversion: 0.6.4\n---\n# Body\ntext",
    );
    expect(frontmatter.name).toBe("apex-plan");
    expect(frontmatter.description).toBe("Plan a project");
    expect(frontmatter.version).toBe("0.6.4");
    expect(body).toBe("# Body\ntext");
  });

  it("returns the whole input as body when there is no frontmatter", () => {
    const { frontmatter, body } = parseFrontmatter("no frontmatter here");
    expect(frontmatter).toEqual({});
    expect(body).toBe("no frontmatter here");
  });

  it("unquotes quoted values", () => {
    expect(parseFrontmatter('---\nname: "x"\n---\nb').frontmatter.name).toBe("x");
  });
});

describe("installSkills", () => {
  let source: string;
  let dest: string;

  const roster: RosterAgent[] = [
    {
      id: "apex",
      label: "Apex",
      tononeAgent: "apex",
      skills: ["apex-plan", "missing-skill"],
      kind: "plan-implement",
      summary: "lead",
    },
  ];

  beforeEach(() => {
    const root = mkdtempSync(join(tmpdir(), "tonone-src-"));
    source = join(root, "src");
    dest = join(root, "dest");
    // Fake tonone repo layout: team/apex/{agents,skills}
    const skillDir = join(source, "team", "apex", "skills", "apex-plan");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: apex-plan\ndescription: Plan a project\nallowed-tools: Read, Write, Task\nversion: 0.6.4\n---\n# Apex Plan\nScope the work.",
    );
    writeFileSync(join(skillDir, "helper.md"), "supporting doc");
    const agentDir = join(source, "team", "apex", "agents");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(
      join(agentDir, "apex.md"),
      "---\nname: apex\ndescription: Engineering lead\nmodel: opus\n---\nYou are Apex.",
    );
  });

  afterEach(() => {
    rmSync(join(source, ".."), { recursive: true, force: true });
  });

  it("installs present skills, reports missing ones, and normalizes frontmatter", () => {
    const result = installSkills(source, roster, dest);
    expect(result.installed).toEqual(["apex-plan"]);
    expect(result.missing).toEqual(["missing-skill"]);

    const installedMd = readFileSync(join(dest, "apex-plan", "SKILL.md"), "utf8");
    expect(installedMd).toContain("name: apex-plan");
    expect(installedMd).toContain("description: Plan a project");
    // Claude-Code-only frontmatter dropped
    expect(installedMd).not.toContain("allowed-tools");
    expect(installedMd).not.toContain("version:");
    // Body preserved verbatim
    expect(installedMd).toContain("Scope the work.");
    // Supporting files copied
    expect(readFileSync(join(dest, "apex-plan", "helper.md"), "utf8")).toBe("supporting doc");
  });

  it("collects the agent persona", () => {
    const result = installSkills(source, roster, dest);
    expect(result.personas.apex?.name).toBe("apex");
    expect(result.personas.apex?.body).toContain("You are Apex.");
  });

  it("listInstalledSkills reflects what was installed", () => {
    installSkills(source, roster, dest);
    expect(listInstalledSkills(dest)).toEqual(["apex-plan"]);
  });

  it("readPersona returns null when the persona file is absent", () => {
    expect(readPersona(source, "nonexistent")).toBeNull();
  });

  it("installs a bundled skill without a tonone source directory", () => {
    const bundle = join(source, "bundle");
    const bundledSkill = join(bundle, "sift-triage");
    mkdirSync(bundledSkill, { recursive: true });
    writeFileSync(
      join(bundledSkill, "SKILL.md"),
      "---\nname: sift-triage\ndescription: Triage tickets\n---\n# Sift",
    );
    const bundledRoster: RosterAgent[] = [{
      id: "sift",
      label: "Sift",
      tononeAgent: "sift",
      source: "bundled",
      skills: ["sift-triage"],
      kind: "triage",
      summary: "triage",
    }];

    const result = installSkills("", bundledRoster, dest, undefined, bundle);
    expect(result.installed).toEqual(["sift-triage"]);
    expect(result.personas).toEqual({});
    expect(readFileSync(join(dest, "sift-triage", "SKILL.md"), "utf8")).toContain("# Sift");
  });

  it("falls back to a bundled workflow skill for a Tonone-backed agent", () => {
    const bundle = join(source, "bundle");
    const bundledSkill = join(bundle, "grill-me");
    mkdirSync(bundledSkill, { recursive: true });
    writeFileSync(
      join(bundledSkill, "SKILL.md"),
      "---\nname: grill-me\ndescription: Clarify work\n---\n# Grill Me",
    );
    const apexWithBundledSkill: RosterAgent[] = [{
      ...roster[0],
      skills: ["apex-plan", "grill-me"],
    }];

    const result = installSkills(source, apexWithBundledSkill, dest, undefined, bundle);

    expect(result.installed).toEqual(["apex-plan", "grill-me"]);
    expect(result.missing).toEqual([]);
    expect(readFileSync(join(dest, "grill-me", "SKILL.md"), "utf8")).toContain("# Grill Me");
  });

  it("prefers a package-bundled skill over the Tonone skill of the same name", () => {
    const bundle = join(source, "bundle");
    const bundledSkill = join(bundle, "apex-plan");
    mkdirSync(bundledSkill, { recursive: true });
    writeFileSync(
      join(bundledSkill, "SKILL.md"),
      "---\nname: apex-plan\ndescription: Local policy\n---\n# Local Apex Plan",
    );

    const result = installSkills(source, roster, dest, undefined, bundle);

    expect(result.installed).toEqual(["apex-plan"]);
    const installedMd = readFileSync(join(dest, "apex-plan", "SKILL.md"), "utf8");
    expect(installedMd).toContain("# Local Apex Plan");
    expect(installedMd).not.toContain("Scope the work.");
  });

  it("installs a shared top-level Tonone skill", () => {
    const sharedSkill = join(source, "skills", "relay-ship");
    mkdirSync(sharedSkill, { recursive: true });
    writeFileSync(
      join(sharedSkill, "SKILL.md"),
      "---\nname: relay-ship\ndescription: Ship changes\nversion: 1\n---\n# Relay Ship",
    );
    const relayRoster: RosterAgent[] = [{
      ...roster[0],
      id: "relay",
      tononeAgent: "relay",
      skills: ["relay-ship"],
    }];

    const result = installSkills(source, relayRoster, dest);

    expect(result.installed).toEqual(["relay-ship"]);
    expect(result.missing).toEqual([]);
    expect(readFileSync(join(dest, "relay-ship", "SKILL.md"), "utf8"))
      .toContain("# Relay Ship");
  });
});

describe("defaultSkillsInstallDir", () => {
  it("uses the active profile workspace when provided", () => {
    expect(defaultSkillsInstallDir("/profiles/reviewer/workspace")).toBe(
      "/profiles/reviewer/workspace/skills/tonone",
    );
  });
});
