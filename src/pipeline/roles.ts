/**
 * roles.ts — the specialist-agent registry for the state-driven orchestrator.
 *
 * Each role binds an OpenClaw skill (deployed under the workspace skills root)
 * to an execution backend and a tool policy:
 *
 *  - IMPLEMENT roles (Spine/Prism/Flux/Forge) delegate to `codex exec`, which
 *    writes/edits/tests in its own --full-auto sandbox inside the worktree
 *    (past OpenClaw's default-deny exec gate). They never edit files directly.
 *  - REVIEW roles (Apex-review/Warden/Proof) run the embedded agent READ-ONLY
 *    (all write tools denied) and end with a single machine-parseable verdict
 *    line so the orchestrator can gate.
 *  - PLAN role (Apex) runs embedded read-only and emits a routing plan naming
 *    which implementers to invoke and what each should build.
 *  - PRODUCT roles (Helm/Lumen) run embedded read-only and emit a written
 *    brief / analysis — no code.
 *
 * The detailed behaviour of each role lives in its SKILL.md (deployed in Stage
 * 1). This module only wires WHO the agent is, WHICH skill to follow, HOW it
 * executes, and — for reviewers — the verdict tag to emit.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** How a role's work is executed. */
export type RoleBackend = "codex" | "embedded";

/** The phase-kind a role is primarily built for. */
export type RoleKind = "plan" | "implement" | "review" | "product";

export interface RoleDef {
  /** Stable id — also the agent id and Linear session-key prefix. */
  id: string;
  /** Display name shown in Linear activity. */
  label: string;
  /** OpenClaw skill name to bind (matches SKILL.md `name:` frontmatter). */
  skill: string;
  /** Default execution backend (overridable per role via config). */
  backend: RoleBackend;
  /** Deny all write-capable tools (embedded runner only). */
  readOnly: boolean;
  /** Primary phase-kind. */
  kind: RoleKind;
  /**
   * Verdict tag a reviewer emits, e.g. "SECURITY" → the last line of its output
   * must be `SECURITY: pass` or `SECURITY: fail — <reason>`. Undefined for
   * non-gating roles.
   */
  verdictTag?: string;
  /**
   * How a reviewer publishes on the PR: "comment" (post findings, never approve
   * — Warden) or "approve" (approve/request-changes, may leave inline comments —
   * Apex Reviewer). Undefined for non-review roles.
   */
  reviewStyle?: "comment" | "approve";
  /**
   * Publish to the PR only when blocking (Warden): a passing review posts
   * nothing, a failing one posts a single REQUEST_CHANGES with the findings.
   */
  publishOnlyBlocking?: boolean;
  /** Reviewer leaves inline line-level comments (Apex Reviewer). */
  inlineComments?: boolean;
  /**
   * Agent ids this role may delegate to as in-session subagents (sessions_spawn).
   * Set for the coding lead (Apex) and reviewer lead (Apex Reviewer).
   */
  subagents?: string[];
  /** One-line persona used in the system prompt (skill carries the detail). */
  summary: string;
}

/**
 * The nine specialist roles. `id` doubles as the OpenClaw agent id — an entry
 * with the same id in `config.agents.list` supplies a per-role model override;
 * otherwise the run uses `agents.defaults.model`.
 */
export const ROLES: Record<string, RoleDef> = {
  apex: {
    id: "apex",
    label: "Apex",
    skill: "apex-plan",
    backend: "embedded",
    readOnly: true,
    kind: "plan",
    subagents: ["spine", "relay", "flux", "prism", "forge"],
    summary:
      "the engineering lead — you scope the work, delegate to your specialist subagents in-session, and review the result before it moves on.",
  },
  "apex-reviewer": {
    id: "apex-reviewer",
    label: "Apex Reviewer",
    skill: "apex-review",
    backend: "embedded",
    readOnly: true,
    kind: "review",
    verdictTag: "REVIEW",
    reviewStyle: "approve",
    inlineComments: true,
    subagents: ["spine", "warden", "proof", "forge", "prism"],
    summary: "the lead code reviewer — you review correctness, design, and conventions, and can delegate review facets to specialists.",
  },
  spine: {
    id: "spine",
    label: "Spine",
    skill: "spine-api",
    backend: "codex",
    readOnly: false,
    kind: "implement",
    summary: "the backend specialist — APIs, services, business logic, data access.",
  },
  relay: {
    id: "relay",
    label: "Relay",
    skill: "relay-pipeline",
    backend: "codex",
    readOnly: false,
    kind: "implement",
    summary: "the CI/CD & deployment specialist — pipelines, containers, release strategy.",
  },
  prism: {
    id: "prism",
    label: "Prism",
    skill: "prism-ui",
    backend: "codex",
    readOnly: false,
    kind: "implement",
    summary: "the frontend specialist — UI components, client-side state, styling, DX.",
  },
  flux: {
    id: "flux",
    label: "Flux",
    skill: "flux-schema",
    backend: "codex",
    readOnly: false,
    kind: "implement",
    summary: "the data-pipeline specialist — ETL/ELT, event/data schemas, migrations, warehousing.",
  },
  forge: {
    id: "forge",
    label: "Forge",
    skill: "forge-infra",
    backend: "codex",
    readOnly: false,
    kind: "implement",
    summary: "the infrastructure specialist — IaC, serverless/deploy config, networking, CI/CD.",
  },
  warden: {
    id: "warden",
    label: "Warden",
    skill: "warden-audit",
    backend: "embedded",
    readOnly: true,
    kind: "review",
    verdictTag: "SECURITY",
    reviewStyle: "comment",
    publishOnlyBlocking: true,
    summary: "the security reviewer — you audit the change for authz, secrets, injection, and supply-chain risk.",
  },
  proof: {
    id: "proof",
    label: "Proof",
    skill: "proof-strategy",
    backend: "embedded",
    readOnly: true,
    kind: "review",
    verdictTag: "QA",
    reviewStyle: "comment",
    summary: "the QA specialist — you verify the change against its acceptance criteria and run the tests.",
  },
  helm: {
    id: "helm",
    label: "Helm",
    skill: "helm-brief",
    backend: "embedded",
    readOnly: true,
    kind: "product",
    summary: "the product strategist — you turn a raw feature idea into a crisp product brief.",
  },
  lumen: {
    id: "lumen",
    label: "Lumen",
    skill: "lumen-metrics",
    backend: "embedded",
    readOnly: true,
    kind: "product",
    summary: "the product analyst — metrics, funnels, retention, and measurement plans.",
  },
};

/** All role ids, in a stable order. */
export const ROLE_IDS = Object.keys(ROLES);

/**
 * Resolve a role definition by id (case-insensitive).
 * @param id - the role id (e.g. "spine")
 * @returns the role definition, or undefined if unknown
 */
export function resolveRole(id: string): RoleDef | undefined {
  return ROLES[id?.toLowerCase?.()];
}

/**
 * The implementer roles Apex may route work to.
 * @returns the implement-kind role definitions
 */
export function implementerRoles(): RoleDef[] {
  return ROLE_IDS.map((id) => ROLES[id]).filter((r) => r.kind === "implement");
}

/**
 * Per-role model override from plugin config (`roleModels[<id>]`), falling back
 * to undefined (which lets the runtime use `agents.defaults.model`).
 * @param role - the role definition
 * @param pluginConfig - the plugin config object
 * @returns a "provider/model" string, or undefined
 */
export function resolveRoleModel(
  role: RoleDef,
  pluginConfig?: Record<string, unknown>,
): string | undefined {
  const map = pluginConfig?.roleModels as Record<string, string> | undefined;
  const v = map?.[role.id];
  return typeof v === "string" && v ? v : undefined;
}

/**
 * Per-role backend override from plugin config (`roleBackends[<id>]`), falling
 * back to the role's declared default backend.
 * @param role - the role definition
 * @param pluginConfig - the plugin config object
 * @returns the effective backend for this role
 */
export function resolveRoleBackend(
  role: RoleDef,
  pluginConfig?: Record<string, unknown>,
): RoleBackend {
  const map = pluginConfig?.roleBackends as Record<string, string> | undefined;
  const v = map?.[role.id];
  return v === "codex" || v === "embedded" ? v : role.backend;
}

// ---------------------------------------------------------------------------
// Skill-body loader (also used as a fallback for embedded skill discovery)
// ---------------------------------------------------------------------------

/**
 * Legacy default directory holding deployed Tonone role skills.
 */
function defaultSkillsDir(): string {
  return join(homedir(), ".openclaw", "workspace-coding", "skills", "tonone");
}

/**
 * Load a role's SKILL.md body (frontmatter stripped) for prompt inlining.
 *
 * The active profile workspace is checked first so reviewer and coding
 * profiles do not accidentally share a hard-coded skill root. The configured
 * install/source directories and legacy coding root remain supported.
 * @param role - the role definition
 * @param pluginConfig - the plugin config (reads optional `skillsDir` override)
 * @param workspace - active OpenClaw profile workspace
 * @returns the skill body text, or null if unavailable
 */
export function loadSkillGuidance(
  role: RoleDef,
  pluginConfig?: Record<string, unknown>,
  workspace?: string,
): string | null {
  const configuredSource = pluginConfig?.skillsDir as string | undefined;
  const configuredInstall = pluginConfig?.skillsInstallDir as string | undefined;
  const roots = [
    configuredSource,
    configuredInstall,
    ...(workspace
      ? [join(workspace, "skills"), join(workspace, "skills", "tonone")]
      : []),
    defaultSkillsDir(),
    join(homedir(), ".openclaw", "workspace-coding", "skills", "littledata"),
  ].filter((value, index, all): value is string =>
    typeof value === "string" && value.length > 0 && all.indexOf(value) === index
  );

  for (const root of roots) {
    for (const directoryName of [role.skill, role.id]) {
      try {
        const raw = readFileSync(join(root, directoryName, "SKILL.md"), "utf8");
        // Strip a leading YAML frontmatter block (--- ... ---).
        const body = raw.replace(/^---\n[\s\S]*?\n---\n/, "").trim();
        if (body) return body;
      } catch {
        // Try the next profile/config/legacy location.
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Tool policy — what a role agent may NOT use
// ---------------------------------------------------------------------------

/**
 * Tools denied to a specialist role's embedded run.
 *
 * Agents generally keep full Linear access (read, comment, sub-issues). Apex's
 * plan turn is the exception: its task already includes the complete issue and
 * it must finish with a small JSON result, so a redundant `linear_issues` call
 * is denied there. Ticket transitions remain owned by the pipeline.
 *
 * Read-only roles (reviewers/planner/product) still can't invoke the code CLIs,
 * so a "review" phase can't silently rewrite code — that's about phase
 * semantics, not Linear.
 * @param role - the role definition
 * @returns tool names/groups to deny for this role's embedded run
 */
export function roleToolsDeny(role: RoleDef): string[] {
  if (!role.readOnly) return [];
  return [
        "cli_codex",
        "cli_claude",
        "cli_gemini",
        // The prepared ticket container is the authoritative repository. These
        // connector tools turn a local inspection into dozens of slow remote
        // calls and cannot see unpushed work.
        "codex_apps.github_search",
        "codex_apps.github_fetch_file",
        "github_search",
        "github_fetch_file",
        // Planning already receives the complete issue body. Re-fetching it
        // produced a huge connector payload in the failed EXP-1826 turn and
        // distracted Apex from returning its required JSON result.
        ...(role.id === "apex" ? ["linear_issues"] : []),
      ];
}

// ---------------------------------------------------------------------------
// System-prompt builder
// ---------------------------------------------------------------------------

export interface RolePromptOpts {
  /** The Linear issue identifier (e.g. "CORE-1740"). */
  identifier: string;
  /** The phase the role is running in (may differ from role.kind for Apex). */
  phase: RoleKind;
  /**
   * The execution backend. Determines how the skill is referenced: the embedded
   * runner has OpenClaw's native skill system, but codex does NOT — so for codex
   * we say the playbook is inlined and it implements directly (no skill/cli_*
   * tools), instead of the misleading "use the `foo` skill".
   */
  backend?: RoleBackend;
  /**
   * Extra instructions specific to this invocation (e.g. Apex's plan for the
   * implementer, or the reviewer's focus). Appended verbatim.
   */
  extra?: string;
}

/**
 * Build the extra system prompt that binds a role + its skill to a run. Kept
 * lean — the behavioural detail lives in the role's SKILL.md, which OpenClaw
 * injects when the agent uses the skill.
 * @param role - the role definition
 * @param opts - invocation context (identifier, phase, extra instructions)
 * @returns the system-prompt fragment to pass as `extraSystemPrompt`
 */
export function buildRolePrompt(role: RoleDef, opts: RolePromptOpts): string {
  const lines: string[] = [`You are ${role.label}, ${role.summary}`];
  if (opts.backend === "codex") {
    // codex has no OpenClaw skill system or cli_* tools — the skill body is
    // inlined by the caller; it implements directly with file + shell access.
    lines.push(
      "Your specialist playbook is included below — follow it. You do NOT have " +
        "an OpenClaw skill system or any cli_* tools; implement DIRECTLY by " +
        "reading/editing files and running shell commands in the worktree.",
    );
  } else {
    lines.push(`Use the \`${role.skill}\` skill and follow it strictly.`);
  }
  lines.push(
    `You are working on Linear issue ${opts.identifier}.`,
    // The pipeline owns ticket TRANSITIONS — it advances the ticket (per config)
    // only when a phase succeeds. Agents keep Linear access for reads/comments/
    // sub-issues; they just must not move the ticket themselves.
    "Do NOT change the ticket's workflow state, status, or cycle — the pipeline " +
    "handles all ticket transitions. You may read the issue for context, but put " +
      "all plans, progress and results in the AgentSession — never post ticket comments.",
  );

  if (opts.phase === "implement") {
    lines.push(
      "Implement ONLY the work assigned to you below, in the worktree provided.",
      "Read CLAUDE.md / AGENTS.md first, follow project conventions, run the tests,",
      "and commit your work with a clear message. Return a concise summary of what",
      "you changed and the test results. Do NOT touch the Linear issue.",
      "Do NOT push, open a PR, launch another Codex/agent, or attempt Apex review yourself.",
      "Return control after the commit; the orchestrator owns push, PR creation, and Apex review.",
      "Start with container_snapshot. Use at most one targeted discovery batch before editing, batch related",
      "changes into one patch where practical, and run container_validate once after the final edit.",
      "Never base64-encode repository files or run one git show per file.",
    );
  } else if (opts.phase === "review") {
    lines.push(
      "You are REVIEWING, not implementing — read and analyse only, change nothing.",
      "The prepared ticket container is the authoritative source, including unpushed work. " +
        "Start with container_snapshot, then use bounded, batched container_exec or container_search_code calls " +
        "until you have inspected the complete changed surface and relevant code paths. A truncated diff preview " +
        "is never sufficient for a verdict. Do not browse repository files through GitHub search/fetch tools.",
      ...(role.id === "apex-reviewer"
        ? [
            "Perform the primary review yourself. Do not spawn Warden or Proof; they run as separate configured gates.",
            "For an ordinary single-area PR, spawn no specialist. Delegate at most one narrowly scoped specialist only",
            "when the diff genuinely requires domain expertise you cannot cover from the prepared snapshot and code.",
            "Your verdict is independent. Inspect human review requests and confirm whether the current code addresses",
            "them, but never fail merely because another reviewer has not approved, still has a change request recorded,",
            "or owns an unresolved thread. Do not quote raw hosting-provider status fields in the published review.",
          ]
        : []),
      role.verdictTag
        ? `End your response with EXACTLY one verdict line:\n\`${role.verdictTag}: pass\`  or  \`${role.verdictTag}: fail — <one-line reason>\``
        : "",
    );
  } else if (opts.phase === "plan") {
    lines.push(
      "Produce an implementation plan. Read the issue and the codebase, then decide",
      "which implementer specialists own which concerns and what each must build.",
      "The prepared ticket container is the authoritative codebase. Start with container_snapshot, " +
        "then use at most one targeted read/search batch to close a concrete planning gap. Avoid serial " +
        "file-fetch calls and do not browse repository files through GitHub search/fetch tools.",
    );
  } else if (opts.phase === "product") {
    lines.push("Produce your written deliverable only — do not write code.");
  }

  if (opts.extra) lines.push("", opts.extra);
  return lines.filter(Boolean).join("\n");
}

// ---------------------------------------------------------------------------
// Verdict parsing (gating)
// ---------------------------------------------------------------------------

export interface ReviewVerdict {
  pass: boolean;
  reason: string;
}

/**
 * Parse a reviewer's `TAG: pass|fail — reason` verdict line from its output.
 * Scans from the end so the final verdict wins. Defaults to FAIL when no line
 * is found — a review that produced no verdict must not silently pass a gate.
 * @param output - the reviewer's raw output
 * @param tag - the verdict tag to look for (e.g. "SECURITY")
 * @returns the parsed verdict (pass=false when absent/unparseable)
 */
export function parseReviewVerdict(output: string, tag: string): ReviewVerdict {
  const escapedTag = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Strip common markdown/JSON punctuation so these all parse equivalently:
  // REVIEW: pass, **REVIEW VERDICT:** pass, `Verdict: pass`, {"verdict":"pass"}.
  const normalized = output.replace(/[`*_\"]/g, "");
  const re = new RegExp(`(?:${escapedTag}(?:\\s+VERDICT)?|VERDICT)\\s*[:=]\\s*(pass|fail)\\b[^\\n}]*`, "gi");
  const matches = normalized.match(re);
  if (!matches?.length) {
    return { pass: false, reason: `no ${tag} verdict line found in review output` };
  }
  const last = matches[matches.length - 1];
  const pass = /:\s*pass\b/i.test(last);
  // Reason = text after an em-dash / hyphen separator, if present.
  const reasonMatch = last.match(/(?:—|-{1,2})\s*(.+)$/);
  const reason = reasonMatch ? reasonMatch[1].trim() : (pass ? "passed" : "failed");
  return { pass, reason };
}
