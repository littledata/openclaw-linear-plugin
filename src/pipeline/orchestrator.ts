/**
 * orchestrator.ts — the state-driven specialist pipeline.
 *
 * Given a StatePlan resolved from the ticket's Linear workflow state, run the
 * plan's phases in order:
 *
 *   plan-implement : Apex plans + routes implementer specialists → they build
 *                    (via codex, in the worktree) → Apex self-reviews → PR.
 *   review         : a reviewer (Warden / Apex / Proof) reads the change and
 *                    emits a pass/fail verdict; a fail gates and triggers a
 *                    bounded codex fix, then re-review.
 *   product        : a product role (Helm / Lumen) emits a written brief.
 *
 * TRANSITIONS ARE CONFIG-DRIVEN: the ticket advances to onSuccess only when
 * every phase succeeds, or moves to onFailure after a gated failure. Terminal
 * runs close the Agent Session and release Issue.delegate by default.
 *
 * Every actionable dispatch runs this state-driven pipeline in its ticket
 * container. The current Linear workflow state selects the phase plan.
 */

import { randomUUID } from "node:crypto";
import { apexContextSessionId } from "./apex-context.js";
import { runAgent, READ_ONLY_DENY, HOST_CODE_RUNNER_DENY } from "../agent/agent.js";
import {
  execCodexInContainer,
  containerGitStatus,
  containerBranchCommitMessages,
  checkoutPullRequestInContainer,
  openPrInContainer,
  publishPullRequestReviewInContainer,
  resolveReviewerThreadsInContainer,
  repoWorkdir,
  WORK_ROOT,
  type ContainerGitStatus,
} from "../infra/container-runner.js";
import { readManifest, writeManifest, updateManifest, savePlan, saveWorkerOutput, appendLog } from "./artifacts.js";
import { completeDispatch, updateDispatchProgress, type ActiveDispatch } from "./dispatch-state.js";
import type { HookContext } from "./hook-context.js";
import type { ActivityContent } from "../api/linear-api.js";
import {
  ROLES,
  resolveRole,
  implementerRoles,
  buildRolePrompt,
  parseReviewVerdict,
  resolveRoleModel,
  resolveRoleBackend,
  loadSkillGuidance,
  roleToolsDeny,
  type RoleDef,
  type RoleKind,
  type ReviewVerdict,
} from "./roles.js";
import {
  resolveTargetState,
  phaseAgentId,
  phaseKind,
  statePlanCompletionMessage,
  type StatePlan,
  type PlanPhase,
  type PhaseKind,
} from "./state-plan.js";
import { buildWorkspacePrompt } from "./workspace-prompt.js";
import {
  inspectPullRequestMergeReadiness,
  type PullRequestMergeReadiness,
} from "../infra/github-pr-readiness.js";
import {
  getPlanApproval,
  savePlanApproval,
  consumePlanApproval,
  type PlanApprovalState,
} from "./plan-approval-state.js";
import { optionsSignal } from "./select-signal.js";
import { isCancelled, clearCancel } from "./cancellation.js";
import { getActiveSession } from "./active-session.js";
import { isCodexHarnessSteeringEnabled } from "../agent/codex-steering.js";
import { createSessionPlan, getSessionPlan, disposeSessionPlan, type AssignmentInput } from "./agent-plan.js";
import {
  captureNativeSubagentGeneration,
  waitForNativeSubagentBatch,
} from "./native-subagent-batch.js";
import { buildImplementationWorkflowSystemPrompt } from "./implementation-contract.js";
import { parseGitHubPullRequestUrl } from "./review-context.js";
import {
  appendQaInstructions,
  normalizeQaInstructions,
  removeQaInstructions,
} from "./qa-instructions.js";
import {
  delegateRoutingConfig,
  resolveDelegateOwnerForState,
} from "./delegate-routing.js";

/**
 * Deny list for the coding LEAD: host writes/exec/code-runners are blocked (all
 * mutation goes through container_* tools), but sessions_spawn/sessions_send
 * stay ALLOWED so the lead can delegate to its implementer subagents in-session.
 */
const CODING_LEAD_DENY: string[] = [
  ...READ_ONLY_DENY.filter((tool) => tool !== "sessions_spawn" && tool !== "sessions_send"),
  ...HOST_CODE_RUNNER_DENY,
];

/** The agent id that leads the coding phase (delegates to subagents). */
function codingLeadAgentId(pluginConfig?: Record<string, unknown>): string {
  return (pluginConfig?.codingLeadAgentId as string) || (pluginConfig?.implementerAgentId as string) || "apex";
}

/** Whether the Apex plan-approval gate is active (default on). */
function planApprovalEnabled(pluginConfig?: Record<string, unknown>): boolean {
  return pluginConfig?.planApprovalGate !== false;
}

/** Whether to publish the native Linear agent-session plan checklist (default on). */
function agentPlansEnabled(pluginConfig?: Record<string, unknown>): boolean {
  return pluginConfig?.agentPlans !== false;
}

/** Whether successful implementation must publish QA instructions before review. */
function qaInstructionsEnabled(pluginConfig?: Record<string, unknown>): boolean {
  return pluginConfig?.qaInstructions !== false;
}

/**
 * Whether a terminal outcome moves the ticket to the plan's next defined state
 * (onSuccess / onFailure). Default on. Turn off to leave the ticket where it is
 * (e.g. when a human drives the column changes).
 */
function moveTicketOnFinish(pluginConfig?: Record<string, unknown>): boolean {
  return pluginConfig?.moveTicketOnFinish !== false;
}

/**
 * Whether a terminal outcome releases (unassigns) the app from Issue.delegate.
 * Default on. Set false to keep the agent delegated across the transition so the
 * next state's own webhook re-triggers it — letting one agent carry a ticket
 * end-to-end through every stage without a human re-delegating each step.
 */
function unassignSelfOnFinish(pluginConfig?: Record<string, unknown>): boolean {
  return pluginConfig?.unassignSelfOnFinish !== false;
}

/**
 * Human label for a phase's row in the agent-session plan checklist.
 * @param phase - the plan phase
 * @returns a short label, e.g. "Implement", "Code review (Warden)", "QA"
 */
function phaseLabel(phase: PlanPhase): string {
  const kind = phaseKind(phase);
  const agentLabel = (() => {
    const id = phaseAgentId(phase);
    return id ? (resolveRole(id)?.label ?? id) : undefined;
  })();
  if (kind === "plan-implement") return "Implement";
  if (kind === "qa") return agentLabel ? `QA (${agentLabel})` : "QA";
  return agentLabel ? `Code review (${agentLabel})` : "Code review";
}

export interface OrchIssue {
  id: string;
  identifier: string;
  title: string;
  description?: string | null;
  teamId?: string;
}

interface Assignment {
  role: string;
  task: string;
  /** Ordered, concrete actions this specialist will take (the step-by-step plan). */
  steps?: string[];
}

interface RoleRunResult {
  success: boolean;
  output: string;
}

interface StructuredReviewResult extends ReviewVerdict {
  output: string;
  infrastructureFailure?: boolean;
}

interface ReviewRecord {
  role: RoleDef;
  verdict: StructuredReviewResult;
}

interface PhaseResult {
  success: boolean;
  reason?: string;
  /** Detailed gated findings retained for the terminal session/comment handoff. */
  details?: string;
  /** Substantive review retained until the complete review bundle is published. */
  review?: ReviewRecord;
  /** Tool/sandbox/auth failure; never publish as a code verdict. */
  infrastructureFailure?: boolean;
  /** External checks are still running; pause in place rather than remediate. */
  awaitingExternal?: boolean;
  /** Newly opened PRs that must settle in Linear before a state transition. */
  publicationUrls?: string[];
}

interface ReviewFailure {
  label: string;
  result: PhaseResult;
}

/** Optional continuation data when a stopped state plan resumes. */
export interface StatePlanRunOptions {
  /** User direction for the first resumed phase. */
  resumeGuidance?: string;
  /** Resume at the persisted phase rather than restarting the whole plan. */
  resume?: boolean;
}

/** Max bounded rework attempts (config `maxReworkAttempts`, default 2). */
function maxRework(pluginConfig?: Record<string, unknown>): number {
  const v = pluginConfig?.maxReworkAttempts;
  return typeof v === "number" && v >= 0 ? v : 2;
}

/** Codex inactivity + hard timeouts (config `inactivitySec`/`toolTimeoutSec`). */
function resolveCodexTimeouts(cfg?: Record<string, unknown>): { inactivityMs: number; timeoutMs: number } {
  const inactivitySec = typeof cfg?.inactivitySec === "number" ? cfg.inactivitySec : 3600;
  const toolTimeoutSec = typeof cfg?.toolTimeoutSec === "number" ? cfg.toolTimeoutSec : 7200;
  return { inactivityMs: inactivitySec * 1000, timeoutMs: toolTimeoutSec * 1000 };
}

/**
 * Ensure a `.claw/manifest.json` exists so updateManifest / buildSummaryFromArtifacts
 * work and a future session can read this run's status. Best-effort.
 */
function ensureManifest(dispatch: ActiveDispatch): void {
  try {
    if (readManifest(dispatch.worktreePath)) return;
    writeManifest(dispatch.worktreePath, {
      issueIdentifier: dispatch.issueIdentifier,
      issueTitle: dispatch.issueTitle ?? dispatch.issueIdentifier,
      issueId: dispatch.issueId,
      tier: dispatch.tier,
      model: dispatch.model,
      dispatchedAt: dispatch.dispatchedAt,
      worktreePath: dispatch.worktreePath,
      branch: dispatch.branch,
      attempts: dispatch.attempt,
      status: "orchestrating",
      plugin: "openclaw-linear",
    });
  } catch { /* best effort */ }
}

/** Update the manifest status (best-effort). */
function setStatus(dispatch: ActiveDispatch, status: string): void {
  try { updateManifest(dispatch.worktreePath, { status }); } catch { /* best effort */ }
}

/** Stream an activity line to the ticket's Linear agent session (best-effort). */
function emit(ctx: HookContext, dispatch: ActiveDispatch, content: ActivityContent): void {
  if (!dispatch.agentSessionId) return;
  ctx.linearApi.emitActivity(dispatch.agentSessionId, content).catch(() => {});
}

/**
 * Describe the user-facing orchestration route without leaking backend/runtime
 * implementation details such as `embedded` or `codex` into AgentSession UX.
 * @param role - role beginning work
 * @param phase - role phase selected by the state plan
 * @param approval - current planning/remediation contract, when applicable
 * @returns concise activity shown in Linear
 */
export function orchestrationStartMessage(
  role: Pick<RoleDef, "id" | "label">,
  phase: RoleKind,
  approval?: Pick<PlanApprovalState, "kind" | "status">,
): string {
  if (phase === "plan") {
    if (approval?.kind === "review-remediation") {
      return `${role.label} is starting a code review remediation plan.`;
    }
    if (approval?.status === "pending" || approval?.status === "replan") {
      return `${role.label} is revising the implementation plan.`;
    }
    return `${role.label} is starting an implementation plan.`;
  }
  if (phase === "implement") {
    return `${role.label} is starting implementation.`;
  }
  if (phase === "review") {
    if (role.id === "warden") return `${role.label} is starting security review.`;
    if (role.id === "proof") return `${role.label} is starting QA review.`;
    return `${role.label} is starting code review.`;
  }
  if (role.id === "lumen") return `${role.label} is starting measurement analysis.`;
  return `${role.label} is starting product analysis.`;
}

/** Publish coding progress inside the AgentSession; never create issue comments. */
async function sessionThought(ctx: HookContext, dispatch: ActiveDispatch, body: string): Promise<void> {
  if (!dispatch.agentSessionId) {
    ctx.api.logger.warn(
      `[orchestrator] no AgentSession available for ${dispatch.issueIdentifier}; suppressed ticket output`,
    );
    return;
  }
  await ctx.linearApi.emitActivity(dispatch.agentSessionId, { type: "thought", body }).catch((err) => {
    ctx.api.logger.warn(`[orchestrator] session thought failed for ${dispatch.issueIdentifier}: ${err}`);
  });
}

// ---------------------------------------------------------------------------
// Task-body builder (the DATA; the persona/skill lives in the system prompt)
// ---------------------------------------------------------------------------

function buildRoleTask(issue: OrchIssue, dispatch: ActiveDispatch, extra?: string): string {
  const repos = dispatch.containerRepos ?? [];
  const workspace = repos.length
    ? repos.map((r) => `${r}: ${repoWorkdir(r)}`).join("\n")
    : WORK_ROOT;
  return [
    `Linear issue ${issue.identifier}: ${issue.title}`,
    issue.description ? `\nIssue body:\n${issue.description}` : "",
    `\nRepositories prepared in the ticket container:\n${workspace}`,
    dispatch.reviewPullRequests?.length
      ? `\nLinked pull request(s) — these exact diffs are authoritative:\n${dispatch.reviewPullRequests
          .map((pr) => `- ${pr.repoName}: ${pr.url}`)
          .join("\n")}`
      : "",
    dispatch.grillGuidance ? `\nClarified requirements:\n${dispatch.grillGuidance}` : "",
    extra ? `\n${extra}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

// ---------------------------------------------------------------------------
// Single role invocation (backend-aware)
// ---------------------------------------------------------------------------

/**
 * Run one specialist role for the current phase.
 * @param ctx - hook context (api, linearApi, config)
 * @param dispatch - the active dispatch (worktree, session, attempt)
 * @param role - the role to run
 * @param phase - the phase-kind (drives the role prompt)
 * @param extra - invocation-specific instructions (assignment / review focus)
 * @param issue - the Linear issue context
 * @returns the run result (success + text output)
 */
async function runRole(
  ctx: HookContext,
  dispatch: ActiveDispatch,
  role: RoleDef,
  phase: RoleKind,
  extra: string | undefined,
  issue: OrchIssue,
  sessionId?: string,
): Promise<RoleRunResult> {
  // With harness steering enabled, every specialist runs through OpenClaw's
  // embedded Codex app-server turn and operates on the ticket container via
  // container_* tools. Otherwise preserve the direct in-container Codex review
  // path that avoids connector-based serial GitHub reads.
  const harnessSteering = isCodexHarnessSteeringEnabled(ctx.pluginConfig);
  const backend = harnessSteering
    ? "embedded"
    : phase === "review"
      ? "codex"
      : resolveRoleBackend(role, ctx.pluginConfig);
  const system = buildRolePrompt(role, { identifier: dispatch.issueIdentifier, phase, backend, extra });
  const runtimeConfig = (ctx.api as any).runtime?.config?.current?.() as
    | { agents?: { defaults?: { workspace?: string } } }
    | undefined;
  const skillBody = loadSkillGuidance(
    role,
    ctx.pluginConfig,
    runtimeConfig?.agents?.defaults?.workspace,
  );
  const roleSystem = skillBody
    ? `${system}\n\n## Required specialist guidance (${role.skill})\n${skillBody}`
    : system;
  const task = buildRoleTask(issue, dispatch, extra);

  const approval = role.id === "apex" && phase === "plan"
    ? getPlanApproval(dispatch.issueId)
    : undefined;
  emit(ctx, dispatch, {
    type: "thought",
    body: orchestrationStartMessage(role, phase, approval),
  });
  ctx.api.logger.info(
    `[orchestrator] ${dispatch.issueIdentifier} role=${role.id} phase=${phase} backend=${backend}`,
  );

  if (backend === "codex") {
    // Codex has no OpenClaw skill system, so roleSystem carries the inlined
    // SKILL.md body (or the concise persona fallback when it is unavailable).
    if (!dispatch.containerName) {
      return { success: false, output: "No container provisioned for this dispatch — cannot run codex." };
    }
    // Single target repo → run inside it; multiple → run at /work so the agent
    // can work across the cloned repos.
    const repos = dispatch.containerRepos ?? [];
    const workdir = repos.length === 1 ? repoWorkdir(repos[0]) : WORK_ROOT;
    const { inactivityMs, timeoutMs } = resolveCodexTimeouts(ctx.pluginConfig);
    const r = await execCodexInContainer({
      containerName: dispatch.containerName,
      workdir,
      prompt: `${roleSystem}\n\n${task}`,
      model: resolveRoleModel(role, ctx.pluginConfig) ?? (ctx.pluginConfig?.codexModel as string | undefined),
      effort: ctx.pluginConfig?.codexReasoningEffort as string | undefined,
      timeoutMs,
      inactivityMs,
      linearApi: ctx.linearApi,
      agentSessionId: dispatch.agentSessionId,
      // Reviewers need only the already-synced local checkout. The orchestrator
      // performs authenticated PR refresh/publication outside the model turn,
      // so no GitHub credential is exposed to review Codex.
      githubRole: phase === "implement" ? "coding" : undefined,
      githubRepositories: repos,
      pluginConfig: ctx.pluginConfig,
      logger: ctx.api.logger,
    });
    return { success: r.success, output: r.output };
  }

  const r = await runAgent({
    api: ctx.api,
    agentId: role.id,
    sessionId: sessionId ?? `linear-${role.id}-${dispatch.issueIdentifier}-${dispatch.attempt}`,
    message: task,
    // Embedded OpenClaw normally exposes the native skill. Inline the same
    // guidance as a deterministic fallback if profile discovery ever drifts.
    extraSystemPrompt: roleSystem,
    readOnly: role.readOnly,
    // No role agent may touch the Linear issue — all ticket-lifecycle changes
    // are the orchestrator's job (deterministic, config-driven, on success only).
    toolsDeny: roleToolsDeny(role),
    issueIdentifier: dispatch.issueIdentifier,
    streaming: dispatch.agentSessionId
      ? { linearApi: ctx.linearApi, agentSessionId: dispatch.agentSessionId }
      : undefined,
    abortKey: dispatch.issueId,
  });
  return { success: r.success, output: r.output };
}

// ---------------------------------------------------------------------------
// Apex planning → assignments
// ---------------------------------------------------------------------------

/**
 * Parse and validate Apex's routing JSON into implementer assignments.
 * Invalid, incomplete, or generic output is rejected: callers must retry or
 * stop instead of silently inventing a plan the model never produced.
 * @param output - Apex's raw output
 * @param issue - the issue used to contextualize validation errors
 * @returns the validated, concrete assignments
 * @throws when the output is not a usable specialist plan
 */
export function parseAssignments(output: string, issue: OrchIssue): Assignment[] {
  const validIds = new Set(implementerRoles().map((r) => r.id));
  const match = output.match(/\{[\s\S]*\}/);
  if (!match) {
    throw new Error(`Apex returned no assignment JSON for ${issue.identifier}`);
  }
  try {
    const o = JSON.parse(match[0]);
    if (!Array.isArray(o.assignments) || o.assignments.length === 0) {
      throw new Error("the assignments array is missing or empty");
    }
    const parsed: Assignment[] = o.assignments
      .filter((a: unknown) => a && typeof a === "object")
      .map((a: Record<string, unknown>) => ({
        role: String(a.role ?? "").toLowerCase(),
        task: String(a.task ?? "").trim(),
        steps: Array.isArray(a.steps)
          ? a.steps.map((s: unknown) => String(s).trim()).filter(Boolean)
          : undefined,
      }))
      .filter((a: Assignment) => validIds.has(a.role) && a.task);
    if (!parsed.length) {
      throw new Error("no assignment names a known implementer with a task");
    }
    const qualityError = assignmentQualityError(parsed);
    if (qualityError) throw new Error(qualityError);
    return parsed;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid Apex plan for ${issue.identifier}: ${reason}`);
  }
}

const GENERIC_PLAN_PATTERNS = [
  /\bimplement (?:the |this |requested |assigned )?(?:issue|ticket|change|work)\b/i,
  /\bread (?:the )?(?:issue|ticket)\b/i,
  /\blocate (?:the )?(?:affected|relevant) code\b/i,
  /\bmake (?:the |requested |necessary )?changes?\b/i,
  /\bkeep(?:ing)? it scoped\b/i,
  /\bfinish (?:the )?(?:implementation|issue|ticket)\b/i,
  /\bverify (?:with|using) (?:the )?project'?s? (?:build|tests?)\b/i,
];

/** Return why a parsed plan is too vague to publish, or null when usable. */
function assignmentQualityError(assignments: Assignment[]): string | null {
  for (const assignment of assignments) {
    if (GENERIC_PLAN_PATTERNS.some((pattern) => pattern.test(assignment.task))) {
      return `${assignment.role} task is generic: "${assignment.task}"`;
    }
    if (!assignment.steps || assignment.steps.length < 2) {
      return `${assignment.role} must provide at least two concrete steps`;
    }
    const genericStep = assignment.steps.find((step) =>
      GENERIC_PLAN_PATTERNS.some((pattern) => pattern.test(step)),
    );
    if (genericStep) return `${assignment.role} step is generic: "${genericStep}"`;
    const hasTarget = [assignment.task, ...assignment.steps].some((line) =>
      /[`/\\]|\.[cm]?[jt]sx?\b|\b[a-z]+[A-Z][A-Za-z0-9]*\b|\b[a-z]+_[a-z0-9_]+\b/.test(line) ||
      /\b(?:module|service|repository|controller|handler|schema|migration|query|endpoint|route|component|pipeline|workflow|database|table|field|configuration|config|serverless|terraform|lambda)\b/i.test(line),
    );
    if (!hasTarget) {
      return `${assignment.role} does not name a concrete code area, file, or symbol`;
    }
    const hasValidation = assignment.steps.some((step) =>
      /\b(?:test|spec|lint|typecheck|build|verify|validat|compile)\w*\b/i.test(step),
    );
    if (!hasValidation) return `${assignment.role} does not include a validation step`;
  }
  return null;
}

/**
 * Render Apex's concise visible plan: one LLM-authored row per specialist and a
 * mandatory final Apex review row. Detailed handoff steps remain internal and
 * are independently decomposed by each specialist in its child AgentSession.
 * @param assignments - the plan assignments
 * @returns Markdown suitable for a Linear comment body
 */
function renderPlanMarkdown(assignments: Assignment[]): string {
  const specialists = assignments.map((assignment) => {
    const label = ROLES[assignment.role]?.label ?? assignment.role;
    return `- **${label}** — ${assignment.task}`;
  });
  return [
    ...specialists,
    "- **Apex** — Review specialist work and validate the combined change",
  ].join("\n");
}

/**
 * Recover structured specialist assignments from a prior Linear session plan.
 * Supports both the older nested `↳ Spine` format and the explicit Apex
 * orchestration rows introduced by this plugin.
 * @param planText - formatted Linear Agent Plan text
 * @returns recovered assignments, or [] when the plan is not an Apex plan
 */
export function parsePriorSessionPlan(planText: string): Assignment[] {
  const roles = implementerRoles();
  const roleForLabel = (label: string): RoleDef | undefined =>
    roles.find((role) => role.label.toLowerCase() === label.trim().toLowerCase());
  const assignments: Assignment[] = [];
  let current: Assignment | undefined;
  for (const rawLine of planText.split("\n")) {
    const line = rawLine
      .replace(/^\s*-\s*/, "")
      .replace(/^\[[^\]]+\]\s*/, "")
      .trim();
    const explicit = line.match(/^Wait for\s+(.+?)\s+[—-]\s+(.+)$/i);
    if (explicit) {
      const role = roleForLabel(explicit[1]);
      if (!role) continue;
      current = { role: role.id, task: explicit[2].trim(), steps: [] };
      assignments.push(current);
      continue;
    }
    const nested = line.match(/^↳\s*(.+)$/);
    if (nested) {
      const role = roleForLabel(nested[1]);
      if (!role) continue;
      current = {
        role: role.id,
        task: `Continue the previous ${role.label} assignment.`,
        steps: [],
      };
      assignments.push(current);
      continue;
    }
    const step = line.replace(/^•\s*/, "").trim();
    if (current && rawLine.includes("•") && step) current.steps?.push(step);
  }
  for (const assignment of assignments) {
    if (assignment.task.startsWith("Continue the previous") && assignment.steps?.[0]) {
      assignment.task = assignment.steps[0];
    }
  }
  return assignments;
}

/** Find the newest prior Apex session plan without invoking a model/code scan. */
async function findPriorSessionAssignments(
  ctx: HookContext,
  dispatch: ActiveDispatch,
): Promise<{ assignments: Assignment[]; sessionId: string } | null> {
  if (typeof ctx.linearApi.listAgentSessions !== "function") return null;
  const sessions = await ctx.linearApi.listAgentSessions(dispatch.issueId).catch(() => []);
  for (const session of sessions) {
    if (session.id === dispatch.agentSessionId || !session.plan) continue;
    const assignments = parsePriorSessionPlan(session.plan);
    if (!assignments.length) continue;
    const qualityError = assignmentQualityError(assignments);
    if (!qualityError) return { assignments, sessionId: session.id };
    ctx.api.logger.warn(
      `[orchestrator] ${dispatch.issueIdentifier} ignored generic prior plan from ${session.id}: ${qualityError}`,
    );
  }
  return null;
}

async function runApexPlan(
  ctx: HookContext,
  dispatch: ActiveDispatch,
  issue: OrchIssue,
  feedback?: string,
): Promise<Assignment[]> {
  const roster = implementerRoles()
    .map((r) => `- ${r.id}: ${r.summary}`)
    .join("\n");
  const extra = [
    "Available implementer specialists:",
    roster,
    "",
    "Decide which specialists are needed and exactly what each must build.",
    "Assign the MINIMUM set that covers the work — prefer a single specialist unless",
    "the issue clearly spans concerns (e.g. backend + frontend).",
    "For Apex's visible plan, write exactly one specific `task` per specialist. It must stand",
    "on its own as the specialist row (for example: `Spine - Add a native TMv2 HTTP server",
    "entrypoint while preserving AWS Lambda API behavior`). Do not put substeps in `task`.",
    "Also provide an internal ordered `steps` array with concrete files/areas, behavior, and",
    "validation. These steps are the handoff context for the child; they are not rendered in",
    "Apex's checklist. Do NOT hand a specialist a vague task like `implement the issue`.",
    feedback ? `\nThe user reviewed your previous plan and asked for changes:\n${feedback}\nRevise the plan accordingly.` : "",
    "",
    "Respond with ONLY this JSON object (no prose):",
    '{"assignments":[{"role":"<id>","task":"<one-line goal for this specialist>","steps":["<ordered concrete action>","<next action>"]}],"notes":"<optional>"}',
  ].filter(Boolean).join("\n");

  const failures: string[] = [];
  let assignments: Assignment[] | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const retry = failures.length
      ? [
          "",
          "Your previous planning attempt was rejected by the plan validator:",
          failures[failures.length - 1],
          "Start a fresh answer. Return the complete JSON object after inspection; do not end on a tool call.",
        ].join("\n")
      : "";
    const result = await runRole(
      ctx,
      dispatch,
      ROLES.apex,
      "plan",
      `${extra}${retry}`,
      issue,
      attempt === 0
        ? apexContextSessionId(dispatch.issueIdentifier)
        : `${apexContextSessionId(dispatch.issueIdentifier)}-retry-${randomUUID()}`,
    );
    // STOP is an orchestration outcome, not invalid planner output. Do not let
    // the generic plan validator turn an aborted model run into attempt two.
    if (isCancelled(dispatch.issueId)) {
      throw new Error("orchestration cancelled by user");
    }
    try {
      if (!result.success) throw new Error(`planner run failed: ${result.output}`);
      assignments = parseAssignments(result.output, issue);
      break;
    } catch (err) {
      if (isCancelled(dispatch.issueId)) throw err;
      const reason = err instanceof Error ? err.message : String(err);
      failures.push(reason);
      ctx.api.logger.warn(
        `[orchestrator] ${dispatch.issueIdentifier} rejected Apex plan attempt ${attempt + 1}/2: ${reason}`,
      );
      if (attempt === 0) {
        emit(ctx, dispatch, {
          type: "thought",
          body: "Apex did not return a concrete, complete plan; retrying in a fresh planning session.",
        });
      }
    }
  }
  if (!assignments) {
    throw new Error(
      `Apex could not produce a valid implementation plan after 2 attempts: ${failures.join("; ")}`,
    );
  }

  const planText = renderPlanMarkdown(assignments);
  await sessionThought(ctx, dispatch, `## 🧭 Apex plan\n\n${planText}`);
  // Persist the plan so a future session can read it back on resume.
  try { savePlan(dispatch.worktreePath, `# Plan for ${dispatch.issueIdentifier}\n\n${planText}`); } catch { /* best effort */ }
  return assignments;
}

/**
 * Present Apex's plan to the user and ask for approval before any implementer
 * runs. Emits a clickable Approve / Request-changes elicitation into the agent
 * session. Coding output is never mirrored to a Linear issue comment.
 * @param ctx - hook context
 * @param dispatch - the active dispatch
 * @param assignments - the plan to present
 */
async function presentPlanForApproval(
  ctx: HookContext,
  dispatch: ActiveDispatch,
  assignments: Assignment[],
): Promise<void> {
  const planText = renderPlanMarkdown(assignments);
  const body =
    `## 🧭 Plan ready for your approval\n\n${planText}\n\n` +
    `Reply **approve** to proceed, or tell me what to change.`;
  if (dispatch.agentSessionId) {
    await ctx.linearApi
      .emitActivity(dispatch.agentSessionId, { type: "elicitation", body }, optionsSignal(["Approve", "Request changes"]))
      .catch((err) => ctx.api.logger.warn(`[orchestrator] plan-approval elicitation failed for ${dispatch.issueIdentifier}: ${err}`));
  } else {
    throw new Error(`Plan approval requires an AgentSession for ${dispatch.issueIdentifier}`);
  }
}

/** Ask whether a new Apex run should reuse a plan recovered from earlier work. */
async function presentPreviousPlanForReuse(
  ctx: HookContext,
  dispatch: ActiveDispatch,
  assignments: Assignment[],
): Promise<void> {
  if (!dispatch.agentSessionId) return;
  const body =
    `## 🧭 A previous Apex plan is available\n\n${renderPlanMarkdown(assignments)}\n\n` +
    "Reuse this plan to start immediately, or ask Apex to formulate a new one?";
  await ctx.linearApi.emitActivity(
    dispatch.agentSessionId,
    { type: "elicitation", body },
    {
      signal: "select",
      signalMetadata: {
        options: [
          { label: "Reuse previous plan", value: "reuse_previous_plan" },
          { label: "Create new plan", value: "create_new_plan" },
        ],
      },
    },
  ).catch((err) => {
    ctx.api.logger.warn(`[orchestrator] previous-plan elicitation failed for ${dispatch.issueIdentifier}: ${err}`);
  });
}

// ---------------------------------------------------------------------------
// Phase: plan-implement (Apex → implementers → Apex self-review → PR)
// ---------------------------------------------------------------------------

/**
 * Whether implementers run as a single steerable OpenClaw agent driving the
 * container via tools, versus direct `codex exec` per specialist. The public
 * `workerBackend` selects the direct container runner or an embedded,
 * steerable OpenClaw agent.
 * @param cfg - plugin config
 * @returns true when the container-agent path should be used
 */
export function implementerUsesContainerAgent(cfg?: Record<string, unknown>): boolean {
  return isCodexHarnessSteeringEnabled(cfg) || cfg?.workerBackend !== "codex";
}

/**
 * Run ONE OpenClaw agent that implements the issue inside its per-ticket
 * container. The agent's host filesystem is read-only (READ_ONLY_DENY); its only
 * way to change anything is the container_* tools, so all writes are isolated to
 * the container. A stable per-ticket session id keeps it continuous/steerable
 * across turns.
 * @param ctx - hook context
 * @param dispatch - the active dispatch
 * @param issue - the issue context
 * @param assignments - Apex's specialist plan (used as the implementation brief)
 * @param reworkNote - review findings to address on a rework attempt
 * @returns the agent run result
 */
async function runContainerImplement(
  ctx: HookContext,
  dispatch: ActiveDispatch,
  issue: OrchIssue,
  assignments: Assignment[],
  reworkNote?: string,
): Promise<RoleRunResult> {
  const repos = dispatch.containerRepos ?? [];
  const plan = assignments
    .map((a) => `- ${resolveRole(a.role)?.label ?? a.role}: ${a.task}`)
    .join("\n");
  const lead = resolveRole(codingLeadAgentId(ctx.pluginConfig)) ?? ROLES.apex;
  const workspace = buildWorkspacePrompt({
    identifier: dispatch.issueIdentifier,
    repos: repos.map((r) => ({ name: r, workdir: repoWorkdir(r) })),
    kind: "plan-implement",
  });
  const delegates = (lead.subagents ?? [])
    .map((id) => `${id} (${resolveRole(id)?.summary ?? id})`)
    .join("\n- ");
  const system = [
    `You are ${lead.label}, ${lead.summary}`,
    workspace,
    "",
    "## Leading this implementation",
    "HARD RULES — everything runs INSIDE this ticket's container:",
    "- Run EVERY shell command (including the first inspection like `git status`/`git log`) through `container_exec`.",
    "  NEVER use the host `bash`/shell tool — the host is read-only and such calls are declined and waste the turn.",
    "- NEVER use `cli_codex`, `cli_claude`, or `cli_gemini` — those spawn a code process on the HOST, outside the",
    "  container. You do not have them. Delegate to specialists with `sessions_spawn`; do the rest with `container_*`.",
    "Use the approved specialist breakdown below as a strict delegation budget. Spawn each listed specialist exactly",
    "once for its assigned slice; do not duplicate assignments or add exploratory specialists. Add one unplanned",
    "specialist only if implementation uncovers a concrete blocker outside every approved assignment, and explain why.",
    "Delegate implementation via sessions_spawn — do not write the code yourself. Your available subagents:",
    delegates ? `- ${delegates}` : "- (no subagents configured — implement directly via container_* tools)",
    "Your specialists are DIFFERENT agents from you, so you MUST spawn each with `context: \"isolated\"`. Do NOT use",
    "`context: \"fork\"` — fork only works for a same-agent spawn and will error for a specialist. Each isolated",
    `subagent is automatically bound to THIS ticket's container (Linear ${issue.identifier}), shares your exact`,
    "workspace, and — like you — may only mutate through the container_* tools (host is read-only), so every change",
    "lands in the same repos. When you spawn one, name the ticket and give it a precise task plus the repos/paths to",
    "touch; it starts fresh, so include the context it needs. Tell it explicitly: run ALL commands via container_exec",
    "(never the host bash tool), and its FIRST action is to publish its OWN short, numbered plan for its slice (the",
    "files it will touch and how it will verify) as a brief progress update BEFORE editing — so each specialist's",
    "plan, not just yours, is visible — then post a one-line progress note every few tool batches so it never goes",
    "silent. Wait for each subagent before reviewing its work.",
    "After specialists finish, inspect their committed result and VERIFY once with container_validate, but do not take ownership of",
    "their edits or commits. The orchestrator checks the repository state again after you return control.",
    "Every implementation child receives the immutable workflow below independently as system context and in",
    "its spawn task, so never issue a conflicting ownership or commit instruction.",
    "",
    buildImplementationWorkflowSystemPrompt({
      identifier: issue.identifier,
      branch: dispatch.branch,
      audience: "lead",
    }),
    dispatch.grillGuidance ? `\n## Clarified requirements\n${dispatch.grillGuidance}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const task = [
    `Issue ${issue.identifier}: ${issue.title}`,
    issue.description ? `\nIssue body:\n${issue.description}` : "",
    plan ? `\nSuggested breakdown:\n${plan}` : "",
    reworkNote ? `\n${reworkNote}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  emit(ctx, dispatch, {
    type: "thought",
    body: orchestrationStartMessage(lead, "implement"),
  });

  // Run as the coding LEAD agent (default "apex") so its configured
  // subagents.allowAgents apply and it can delegate via sessions_spawn.
  const agentId = codingLeadAgentId(ctx.pluginConfig);
  const subagentGeneration = captureNativeSubagentGeneration(dispatch.issueIdentifier);
  const r = await runAgent({
    api: ctx.api,
    agentId,
    // Stable per-ticket session → one continuous, steerable lead.
    sessionId: `linear-impl-${dispatch.issueIdentifier}`,
    message: task,
    extraSystemPrompt: system,
    // Deny host writes/exec (mutations go through container_* only) but KEEP
    // sessions_spawn/sessions_send so the lead can delegate to subagents.
    toolsDeny: CODING_LEAD_DENY,
    issueIdentifier: dispatch.issueIdentifier,
    streaming: dispatch.agentSessionId
      ? { linearApi: ctx.linearApi, agentSessionId: dispatch.agentSessionId }
      : undefined,
    abortKey: dispatch.issueId,
  });
  const batch = await waitForNativeSubagentBatch(
    dispatch.issueIdentifier,
    subagentGeneration,
    {
      timeoutMs:
        typeof ctx.pluginConfig?.subagentWaitTimeoutMs === "number"
          ? ctx.pluginConfig.subagentWaitTimeoutMs
          : undefined,
      isCancelled: () => isCancelled(dispatch.issueId),
    },
  );
  if (!batch.spawned) return { success: r.success, output: r.output };
  if (batch.cancelled) {
    return { success: false, output: "Specialist batch was cancelled." };
  }
  if (batch.timedOut) {
    return { success: false, output: "Timed out waiting for the delegated specialist batch." };
  }
  const failures = batch.outcomes.filter((entry) => entry.outcome !== "ok");
  const specialistSummary = batch.outcomes
    .map((entry) => `${entry.key}: ${entry.outcome}${entry.detail ? ` — ${entry.detail}` : ""}`)
    .join("\n");
  return {
    success: r.success && failures.length === 0,
    output: [r.output, specialistSummary].filter(Boolean).join("\n\n"),
  };
}

async function runImplementPhase(
  ctx: HookContext,
  dispatch: ActiveDispatch,
  issue: OrchIssue,
  resumeGuidance?: string,
): Promise<PhaseResult> {
  const limit = maxRework(ctx.pluginConfig);
  const gateOn = planApprovalEnabled(ctx.pluginConfig);
  let approval = getPlanApproval(dispatch.issueId);
  if (!gateOn && approval?.kind !== "review-remediation") approval = undefined;

  if (approval?.kind === "review-remediation" && approval.status === "reuse_pending") {
    // A review contract must never be offered as an old implementation plan.
    // Normalize state persisted by older releases and let Apex route a fresh,
    // bounded remediation assignment from the actual review findings.
    approval = {
      ...approval,
      status: "approved",
      assignments: undefined,
      agentSessionId: dispatch.agentSessionId,
    };
    savePlanApproval(approval);
  }

  // Older deployments persisted the hard-coded generic fallback as though it
  // were an Apex-authored plan. Never offer that stale data for reuse or treat
  // it as an approved plan after this validator is deployed.
  if (approval?.assignments?.length) {
    const qualityError = assignmentQualityError(approval.assignments);
    if (qualityError) {
      ctx.api.logger.warn(
        `[orchestrator] ${dispatch.issueIdentifier} discarded invalid saved plan: ${qualityError}`,
      );
      approval = undefined;
    }
  }
  const reviewRemediation = approval?.kind === "review-remediation" && approval.status === "approved";

  // If the local gate predates this deployment (or was already cleaned up),
  // recover the newest structured Apex plan directly from prior Linear
  // AgentSessions. This is deterministic and does not ask Apex to reread code.
  if (gateOn && !approval && !resumeGuidance) {
    const prior = await findPriorSessionAssignments(ctx, dispatch);
    if (prior) {
      approval = {
        issueId: dispatch.issueId,
        issueIdentifier: dispatch.issueIdentifier,
        agentSessionId: prior.sessionId,
        sourceAgentSessionId: prior.sessionId,
        status: "consumed",
        assignments: prior.assignments,
        rounds: 1,
        createdAt: new Date().toISOString(),
      };
      savePlanApproval(approval);
    }
  }

  const previousSessionPlan = Boolean(
    gateOn &&
    !reviewRemediation &&
    approval?.assignments?.length &&
    approval.agentSessionId !== dispatch.agentSessionId &&
    (approval.status === "pending" || approval.status === "consumed"),
  );
  const inApprovalLoop = gateOn && approval?.status === "pending";

  const continuationAssignment = (guidance: string): Assignment[] => [{
    role: "spine",
    task: [
      "Continue the existing implementation in the preserved ticket workspace and OpenClaw session.",
      "Inspect the current work before changing it; do not restart completed work.",
      `User continuation: ${guidance}`,
    ].join("\n"),
  }];

  // Resolve the plan. Approved plans win (use the exact assignments the user
  // signed off on). In the approval loop a user reply is change-request feedback
  // → re-plan with it. Otherwise: a normal resume continues, a fresh turn plans.
  let assignments: Assignment[];
  if (previousSessionPlan) {
    assignments = approval?.assignments as Assignment[];
  } else if (approval?.status === "approved") {
    assignments = approval.assignments?.length
      ? approval.assignments
      : await runApexPlan(
          ctx,
          dispatch,
          issue,
          reviewRemediation
            ? [
                "This is reviewer-requested remediation, not a new implementation plan.",
                "Route the minimum bounded correction needed for the blocking findings below.",
                "Do not reopen requirements, repeat /grill-me, or expand the approved scope.",
                "The remediation must be a separate commit after the reviewed commit.",
                "",
                approval.reviewFindings ?? "The review returned without detailed findings.",
              ].join("\n")
            : undefined,
        );
    if (reviewRemediation && !approval.assignments?.length) {
      approval = { ...approval, assignments };
      savePlanApproval(approval);
    }
  } else if (approval?.status === "replan") {
    const feedback = /^create_new_plan$/i.test(resumeGuidance?.trim() ?? "")
      ? undefined
      : resumeGuidance;
    assignments = await runApexPlan(ctx, dispatch, issue, feedback);
  } else if (inApprovalLoop) {
    assignments = await runApexPlan(ctx, dispatch, issue, resumeGuidance);
  } else if (resumeGuidance) {
    assignments = continuationAssignment(resumeGuidance);
  } else {
    assignments = await runApexPlan(ctx, dispatch, issue);
  }

  // Publish Apex's LLM-authored plan only after it has passed validation. The
  // parent checklist intentionally shows one concise row per specialist; the
  // detailed internal steps are handed to the child, whose own LLM-authored
  // checklist lives in its separate AgentSession.
  const sessionPlan = getSessionPlan(dispatch.issueIdentifier);
  const implementPhaseIndex = dispatch.phaseIndex ?? 0;
  const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  const planAssignments: AssignmentInput[] = assignments.map((a) => ({
    key: a.role,
    label: ROLES[a.role]?.label ?? a.role,
    task: clip(a.task.replace(/\s+/g, " "), 120),
    steps: (a.steps?.length ? a.steps : [a.task]).map((step) => clip(step, 90)),
  }));
  sessionPlan?.setAssignments(implementPhaseIndex, planAssignments);
  await sessionPlan?.flush();

  // A fresh AgentSession found an older Apex plan. Stop here and let the user
  // decide; no code inspection or planning model run has happened.
  if (previousSessionPlan) {
    await presentPreviousPlanForReuse(ctx, dispatch, assignments);
    savePlanApproval({
      ...approval!,
      agentSessionId: dispatch.agentSessionId,
      sourceAgentSessionId: approval?.sourceAgentSessionId ?? approval?.agentSessionId,
      status: "reuse_pending",
    });
    return { success: false, reason: "halted" };
  }

  // Plan-approval gate: pause for the user's sign-off BEFORE any implementer runs.
  // Fires on a fresh planning turn or while iterating the plan (pending approval);
  // a plain STOP→continue (resumeGuidance with no pending approval) is NOT gated.
  if (approval?.status === "approved") {
    consumePlanApproval(dispatch.issueId);
    emit(ctx, dispatch, {
      type: "thought",
      body: reviewRemediation
        ? "🔁 Applying the blocking review findings directly; no second plan approval is required."
        : "✅ Plan approved — implementing.",
    });
  } else if (
    gateOn &&
    (approval?.status === "pending" || approval?.status === "replan" || !resumeGuidance)
  ) {
    await presentPlanForApproval(ctx, dispatch, assignments);
    const rounds = (approval?.rounds ?? 0) + 1;
    savePlanApproval({
      issueId: dispatch.issueId,
      issueIdentifier: dispatch.issueIdentifier,
      agentSessionId: dispatch.agentSessionId,
      status: "pending",
      kind: "initial",
      assignments,
      sourceAgentSessionId: dispatch.agentSessionId,
      rounds,
      createdAt: new Date().toISOString(),
    });
    // Pause like a STOP — the webhook resumes on the user's approve/feedback reply.
    return { success: false, reason: "halted" };
  }
  let lastReason = "";
  let lastReviewFindings = "";
  const useContainerAgent = implementerUsesContainerAgent(ctx.pluginConfig);

  // Container path: each specialist's row flips live via the subagent lifecycle
  // hooks as Apex spawns/finishes it. The direct-codex path has no such signal,
  // so mark the whole breakdown in-progress up front there.
  if (!useContainerAgent) {
    sessionPlan?.setPhaseAssignmentsStatus(implementPhaseIndex, "inProgress");
    await sessionPlan?.flush();
  }

  for (let attempt = 0; attempt <= limit; attempt++) {
    if (isCancelled(dispatch.issueId)) return { success: false, reason: "halted" };
    let beforeStatuses: Array<{ repo: string; status: ContainerGitStatus }>;
    let beforeCommits: Map<string, string>;
    try {
      beforeStatuses = readRepoStatuses(dispatch);
      beforeCommits = new Map(beforeStatuses.map(({ repo, status }) => [repo, status.lastCommit]));
    } catch (err) {
      return { success: false, reason: `could not inspect the ticket workspace before implementation: ${err}` };
    }
    setStatus(dispatch, attempt === 0 ? "implementing" : `reworking (attempt ${attempt + 1})`);
    const attemptOutputs: string[] = [];
    if (useContainerAgent) {
      // One steerable agent per ticket, editing + running ONLY inside its container.
      const { success, output } = await runContainerImplement(
        ctx,
        dispatch,
        issue,
        assignments,
        reworkNoteFrom(lastReviewFindings || lastReason, attempt),
      );
      attemptOutputs.push(output);
      lastReason = success ? "" : `implementation agent failed: ${output.slice(-300)}`;
    } else {
      // Direct codex exec per specialist, sharing the container.
      let attemptFailure = "";
      for (const a of assignments) {
        if (isCancelled(dispatch.issueId)) return { success: false, reason: "halted" };
        const role = resolveRole(a.role) ?? ROLES.spine;
        const commitContract = [
          a.task,
          "",
          buildImplementationWorkflowSystemPrompt({
            identifier: issue.identifier,
            branch: dispatch.branch,
            audience: "specialist",
            roleLabel: role.label,
          }),
          attempt > 0 ? "This invocation is remediation and therefore requires a separate new commit." : "",
        ].filter(Boolean).join("\n");
        const { success, output } = await runRole(
          ctx,
          dispatch,
          role,
          "implement",
          commitContract,
          issue,
        );
        attemptOutputs.push(`## ${role.label}\n${output}`);
        if (!success) {
          attemptFailure = `${role.label} implementation failed: ${summarizeImplementationFailure(output)}`;
          // Keep going to self-review — codex may have partially applied changes.
        }
      }
      lastReason = attemptFailure;
    }
    // Persist this attempt's implementer output for future-session recall.
    try { saveWorkerOutput(dispatch.worktreePath, attempt, attemptOutputs.join("\n\n")); } catch { /* best effort */ }
    try { appendLog(dispatch.worktreePath, { ts: new Date().toISOString(), phase: "worker", attempt, agent: assignments.map((a) => a.role).join("+"), prompt: "", outputPreview: attemptOutputs.join("\n\n").slice(0, 500), success: !lastReason, durationMs: 0 }); } catch { /* best effort */ }

    // STOP may land while the worker is in-flight. Do not run the no-change
    // guard (or leak the worker's final tool output into Linear) after that.
    if (isCancelled(dispatch.issueId)) return { success: false, reason: "halted" };

    let repoStatuses: Array<{ repo: string; status: ContainerGitStatus }>;
    try {
      repoStatuses = readRepoStatuses(dispatch);
    } catch (err) {
      return { success: false, reason: `could not verify committed implementation output: ${err}` };
    }

    // The summary/validation turn is preserved, but the review gate only sees
    // explicit commits. Publication must never manufacture a fallback commit.
    const dirtyRepos = repoStatuses
      .filter(({ status }) => status.hasUncommitted)
      .map(({ repo }) => repo);
    if (dirtyRepos.length) {
      lastReason = `implementation left uncommitted changes in ${dirtyRepos.join(", ")}`;
      emit(ctx, dispatch, {
        type: "thought",
        body: `⚠️ ${lastReason} (attempt ${attempt + 1}/${limit + 1})`,
      });
      if (attempt < limit) continue;
      return {
        success: false,
        reason: `${lastReason}; publication was not attempted because implementation finalization failed`,
      };
    }

    // No-change guard: never review an untouched workspace, even when an agent
    // reports success. Commits already preserved before a resumed turn remain
    // valid; a self-review remediation attempt must add a distinct new commit.
    if (!repoStatuses.some(({ status }) => status.hasChanges)) {
      lastReason = lastReason || "implementation agent completed without producing code changes or commits";
      emit(ctx, dispatch, {
        type: "thought",
        body: `⚠️ No code changes were produced (attempt ${attempt + 1}/${limit + 1}): ${lastReason}`,
      });
      if (attempt < limit) {
        if (!useContainerAgent) {
          assignments = assignments.map((a) => ({
            role: a.role,
            task: `The previous implementation attempt produced no code changes or commits. Implement the assigned work now and verify it:\n${a.task}`,
          }));
        }
        continue; // give rework a shot before giving up
      }
      break; // budget spent — shipImplementation blocks only if nothing is committed
    }
    const newlyCommitted = repoStatuses.filter(
      ({ repo, status }) => beforeCommits.get(repo) !== status.lastCommit,
    );
    const unstructuredCommits = newlyCommitted
      .filter(({ status }) =>
        !status.lastCommitMessage.startsWith(`${issue.identifier}:`) ||
        !/(?:^|\n)Changelog:\s*(?:\n|$)/.test(status.lastCommitMessage) ||
        !/(?:^|\n)Validation:\s*(?:\n|$)/.test(status.lastCommitMessage),
      )
      .map(({ repo }) => repo);
    if (unstructuredCommits.length) {
      lastReason =
        `commit message in ${unstructuredCommits.join(", ")} must start with ` +
        `"${issue.identifier}:" and include Changelog: and Validation: sections`;
      emit(ctx, dispatch, {
        type: "thought",
        body: `⚠️ ${lastReason} (attempt ${attempt + 1}/${limit + 1})`,
      });
      if (attempt < limit) continue;
      return { success: false, reason: lastReason };
    }
    const requiresNewCommit =
      attempt > 0 ||
      (!resumeGuidance && beforeStatuses.some(({ status }) => status.hasChanges));
    if (
      requiresNewCommit &&
      !repoStatuses.some(({ repo, status }) => beforeCommits.get(repo) !== status.lastCommit)
    ) {
      lastReason = "remediation did not create a separate commit";
      emit(ctx, dispatch, {
        type: "thought",
        body: `⚠️ ${lastReason} (attempt ${attempt + 1}/${limit + 1})`,
      });
      if (attempt < limit) continue;
      return { success: false, reason: lastReason };
    }

    // Apex self-review — read-only, gates the phase.
    if (isCancelled(dispatch.issueId)) return { success: false, reason: "halted" };
    setStatus(dispatch, "reviewing");
    const reviewedCommits = repoStatuses
      .filter(({ status }) => status.hasChanges)
      .map(({ repo, status }) => `- ${repo}: ${status.lastCommit}`)
      .join("\n");
    const verdict = await runStructuredReview(
      ctx,
      dispatch,
      issue,
      // Read-only reviewer for the self-review gate (apex is now the writable lead).
      ROLES["apex-reviewer"] ?? ROLES.apex,
      [
        "Self-review the coder commits in the existing Docker workspace against the issue's acceptance criteria.",
        "Inspect the local refs/openclaw/base..HEAD diff in every changed repository; do not use GitHub APIs or connector tools.",
        "Confirm the code is complete and the reported validation is credible. This is the gate before code review.",
        "Commits under review:",
        reviewedCommits,
      ].join("\n"),
    );
    if (verdict.pass) {
      sessionPlan?.setPhaseAssignmentsStatus(implementPhaseIndex, "completed");
      await sessionPlan?.flush();
      const reviewedHeads = new Map(
        repoStatuses
          .filter(({ status }) => status.commitsAhead > 0)
          .map(({ repo, status }) => [repo, status.lastCommit]),
      );
      const publication = await openPr(ctx, dispatch, issue, undefined, reviewedHeads);
      return publication;
    }

    lastReason = verdict.reason;
    lastReviewFindings = verdict.output.trim().slice(-12_000) || verdict.reason;
    if (verdict.infrastructureFailure) {
      // Self-review tooling broke — it's advisory, not a code verdict, so ship
      // the committed work (a human code review remains the real gate) rather
      // than block; don't attach the tooling error as a review finding.
      emit(ctx, dispatch, {
        type: "thought",
        body: `⚙️ Apex self-review tooling failed (attempt ${attempt + 1}/${limit + 1}) — shipping for human code review: ${verdict.reason}`,
      });
      lastReviewFindings = "";
      break;
    }
    emit(ctx, dispatch, {
      type: "thought",
      body: attempt < limit
        ? `🔁 Apex self-review found issues (attempt ${attempt + 1}/${limit + 1}) — fixing autonomously: ${verdict.reason}`
        : `🚢 Apex self-review still has findings after ${limit + 1} attempt(s) — shipping for human code review: ${verdict.reason}`,
    });
    if (attempt < limit && !useContainerAgent) {
      // Legacy codex rework: re-task each implementer on the reviewer's findings.
      // (The container agent gets the findings via reworkNoteFrom(lastReason).)
      assignments = assignments.map((a) => ({
        role: a.role,
        task: `Fix the following review findings, preserving working code:\n${verdict.reason}`,
      }));
    }
  }

  // Attempt budget spent. Self-review findings remain advisory, but repository
  // finalization is not: shipImplementation re-verifies a clean, structured,
  // committed state before allowing human code review to begin.
  return shipImplementation(
    ctx,
    dispatch,
    issue,
    lastReason || "implementation did not pass self-review",
    lastReviewFindings,
  );
}

/**
 * Reduce a failed worker transcript to a short, human-readable reason. Codex
 * transcripts contain command output; the last command can be a multi-megabyte
 * base64 payload, which must never become a Linear failure message.
 * @param output - raw worker output
 * @returns bounded failure summary with encoded/tool payloads removed
 */
export function summarizeImplementationFailure(output: string): string {
  const explicit = output.match(/(?:Codex (?:failed|timed out|killed)[^\n]*|inactivity watchdog[^\n]*|exit \d+)/i)?.[0];
  if (explicit) return explicit.slice(0, 300);

  const cleaned = output
    .replace(/```[\s\S]*?```/g, " [tool output omitted] ")
    .replace(/\b[A-Za-z0-9+/]{160,}={0,2}\b/g, "[encoded tool output omitted]")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "worker exited without a readable error";
  return cleaned.slice(-300);
}

/**
 * Build the rework instruction for a container-agent retry, or undefined on the
 * first attempt / when there's nothing to address.
 * @param lastReason - the previous attempt's failure/verdict reason
 * @param attempt - the current attempt index (0-based)
 * @returns a rework note, or undefined
 */
function reworkNoteFrom(lastReason: string, attempt: number): string | undefined {
  if (attempt === 0 || !lastReason) return undefined;
  return `This is rework attempt ${attempt + 1}. Address these review findings, preserving working code:\n${lastReason}`;
}

/** Read every prepared repository's local git state from the ticket container. */
function readRepoStatuses(
  dispatch: ActiveDispatch,
): Array<{ repo: string; status: ContainerGitStatus }> {
  const repos = dispatch.containerRepos ?? [];
  if (!dispatch.containerName || !repos.length) {
    throw new Error("no ticket container or repositories are available");
  }
  return repos.map((repo) => ({
    repo,
    status: containerGitStatus(dispatch.containerName!, repo),
  }));
}

/**
 * Whether any target repo has working-tree changes or commits since provisioning.
 * Best-effort: a git-status probe that throws is treated as "no changes" for that
 * repo. Used as a hard gate to avoid running a self-review over an untouched
 * workspace, even when the implementation agent reported success.
 * @param dispatch - the active dispatch (needs containerName + containerRepos)
 * @returns true if at least one repo shows changes
 */
export function hasAnyChanges(dispatch: ActiveDispatch): boolean {
  const repos = dispatch.containerRepos ?? [];
  if (!dispatch.containerName || !repos.length) return false;
  for (const repo of repos) {
    try {
      if (containerGitStatus(dispatch.containerName, repo).hasChanges) return true;
    } catch {
      /* treat probe failure as no-signal */
    }
  }
  return false;
}

/**
 * Validate the repository invariants required before review/publication.
 * @param repoStatuses - current status for every prepared repository
 * @param issue - issue whose structured commit prefix is required
 * @param expectedHeads - optional exact SHAs approved by Apex Reviewer
 * @returns a human-readable invariant failure, or undefined when publishable
 */
function publicationReadinessError(
  repoStatuses: Array<{ repo: string; status: ContainerGitStatus }>,
  issue: OrchIssue,
  expectedHeads?: Map<string, string>,
): string | undefined {
  const dirtyRepos = repoStatuses
    .filter(({ status }) => status.hasUncommitted)
    .map(({ repo }) => repo);
  if (dirtyRepos.length) {
    return `working tree is not clean in ${dirtyRepos.join(", ")}`;
  }

  const unstructuredRepos = repoStatuses
    .filter(({ status }) => status.commitsAhead > 0)
    .filter(({ status }) =>
      !status.lastCommitMessage.startsWith(`${issue.identifier}:`) ||
      !/(?:^|\n)Changelog:\s*(?:\n|$)/.test(status.lastCommitMessage) ||
      !/(?:^|\n)Validation:\s*(?:\n|$)/.test(status.lastCommitMessage),
    )
    .map(({ repo }) => repo);
  if (unstructuredRepos.length) {
    return (
      `commit message in ${unstructuredRepos.join(", ")} must start with ` +
      `"${issue.identifier}:" and include Changelog: and Validation: sections`
    );
  }

  if (expectedHeads) {
    const changedAfterReview = repoStatuses
      .filter(({ repo, status }) => {
        const reviewed = expectedHeads.get(repo);
        return reviewed !== undefined && reviewed !== status.lastCommit;
      })
      .map(({ repo }) => repo);
    const missingReviewedRepos = [...expectedHeads.keys()].filter(
      (repo) => !repoStatuses.some((candidate) => candidate.repo === repo),
    );
    const addedAfterReview = repoStatuses
      .filter(({ repo, status }) => status.commitsAhead > 0 && !expectedHeads.has(repo))
      .map(({ repo }) => repo);
    const mismatched = [...changedAfterReview, ...missingReviewedRepos, ...addedAfterReview];
    if (mismatched.length) {
      return `reviewed commit changed before publication in ${[...new Set(mismatched)].join(", ")}`;
    }
  }

  return undefined;
}

/**
 * Build the PR "### Changes" bullets from the branch's structured commits. Pulls
 * the `Changelog:` bullets out of each commit (per the implementer commit
 * contract), de-duplicates them preserving order, and falls back to commit
 * subjects (minus the `IDENTIFIER:` prefix) when no Changelog blocks are present.
 * @param commitMessages - full commit messages on the branch, oldest→newest
 * @param identifier - ticket identifier, stripped from subject fallbacks
 * @returns concise, de-duplicated change bullets for the PR body
 */
export function collectPrChanges(commitMessages: string[], identifier: string): string[] {
  const bullets: string[] = [];
  for (const msg of commitMessages) {
    const section = /(?:^|\n)Changelog:[ \t]*\n([\s\S]*?)(?=\n[ \t]*\n|\n[ \t]*Validation:|$)/.exec(msg);
    if (!section) continue;
    for (const raw of section[1].split("\n")) {
      const item = raw.trim().replace(/^[-*]\s*/, "").trim();
      if (item) bullets.push(item);
    }
  }
  if (bullets.length) return [...new Set(bullets)];
  // Fallback: use commit subjects without the "IDENTIFIER:" prefix.
  const prefix = new RegExp(`^${identifier}:\\s*`);
  return [
    ...new Set(
      commitMessages
        .map((m) => m.split("\n")[0].trim().replace(prefix, "").trim())
        .filter(Boolean),
    ),
  ];
}

/** Resolve a bounded millisecond duration from plugin configuration. */
function configuredDuration(
  pluginConfig: Record<string, unknown> | undefined,
  key: string,
  fallback: number,
): number {
  const value = pluginConfig?.[key];
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

/** Stable identity for comparing a newly opened PR with a Linear attachment. */
function pullRequestPublicationKey(url: string): string {
  const parsed = parseGitHubPullRequestUrl(url);
  if (parsed) return `${parsed.repository.toLowerCase()}#${parsed.number}`;
  return url.trim().replace(/[?#].*$/, "").replace(/\/$/, "").toLowerCase();
}

/** Wait without blocking the event loop. */
function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Wait until every newly opened GitHub PR is visible as a Linear issue
 * attachment and remains visible for a settlement window. Linear's GitHub
 * integration may update the issue state asynchronously when it attaches a
 * PR; waiting here ensures the orchestrator's Code Review transition is the
 * final state write rather than being overwritten by that automation.
 * @param ctx - orchestration dependencies and publication timing config
 * @param issueId - Linear issue id receiving the PR attachments
 * @param pullRequestUrls - newly opened GitHub pull-request URLs
 * @returns true once all PRs remain attached for the settlement window
 */
export async function waitForLinearPullRequestPublication(
  ctx: HookContext,
  issueId: string,
  pullRequestUrls: string[],
): Promise<boolean> {
  if (!pullRequestUrls.length) return true;
  const timeoutMs = configuredDuration(ctx.pluginConfig, "pullRequestSyncTimeoutMs", 45_000);
  const pollMs = configuredDuration(ctx.pluginConfig, "pullRequestSyncPollMs", 750);
  const settleMs = configuredDuration(ctx.pluginConfig, "pullRequestSettleMs", 5_000);
  const expected = new Set(pullRequestUrls.map(pullRequestPublicationKey));
  const deadline = Date.now() + timeoutMs;
  let firstObservedAt: number | undefined;

  do {
    try {
      const details = await ctx.linearApi.getIssueDetails(issueId);
      const attached = new Set(
        (details.attachments?.nodes ?? []).map((attachment) =>
          pullRequestPublicationKey(attachment.url),
        ),
      );
      const allAttached = [...expected].every((key) => attached.has(key));
      if (allAttached) {
        firstObservedAt ??= Date.now();
        if (Date.now() - firstObservedAt >= settleMs) return true;
      } else {
        firstObservedAt = undefined;
      }
    } catch (err) {
      firstObservedAt = undefined;
      ctx.api.logger.warn(
        `[orchestrator] could not confirm Linear PR attachment for ${issueId}: ${err}`,
      );
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    await wait(Math.min(Math.max(pollMs, 25), remainingMs));
  } while (Date.now() <= deadline);

  return false;
}

/**
 * Open a PR per changed repo (cross-repo aware) from inside the container so the
 * Code Review phase has something to review. Repos with no changes are skipped.
 */
async function openPr(
  ctx: HookContext,
  dispatch: ActiveDispatch,
  issue: OrchIssue,
  selfReviewNote?: string,
  expectedHeads?: Map<string, string>,
): Promise<PhaseResult> {
  const repos = dispatch.containerRepos ?? [];
  if (!dispatch.containerName || !repos.length) {
    ctx.api.logger.warn(`[orchestrator] ${issue.identifier} no container/repos to open a PR`);
    return { success: false, reason: "no ticket container or repositories were available for publication" };
  }
  let preflightStatuses: Array<{ repo: string; status: ContainerGitStatus }>;
  try {
    preflightStatuses = readRepoStatuses(dispatch);
  } catch (err) {
    return { success: false, reason: `could not verify publication preconditions: ${err}` };
  }
  const preflightError = publicationReadinessError(preflightStatuses, issue, expectedHeads);
  if (preflightError) {
    ctx.api.logger.warn(
      `[orchestrator] publication precondition failed for ${issue.identifier}: ${preflightError}`,
    );
    return {
      success: false,
      reason: `publication precondition failed: ${preflightError}`,
    };
  }
  const opened: Array<{ repo: string; url: string }> = [];
  const failures: string[] = [];
  const note = selfReviewNote?.trim();
  const flagged = note
    ? `> ⚠️ **Unresolved self-review findings** — the autonomous fix loop did not fully clear these; ` +
      `flagged here for code review:\n>\n${note.split("\n").map((line) => `> ${line}`).join("\n")}\n\n`
    : "";
  for (const repo of repos) {
    try {
      const status = preflightStatuses.find((candidate) => candidate.repo === repo)?.status;
      if (!status) {
        failures.push(`**${repo}**: publication preflight did not return repository status`);
        continue;
      }
      if (!status.hasChanges) {
        continue;
      }
      // Concise changelog from THIS repo's structured commits. The status probe
      // only carries the last commit, so read the full branch log (base..HEAD)
      // and fall back to the last commit if that read is empty/unavailable.
      let branchMessages: string[] = [];
      try {
        branchMessages = containerBranchCommitMessages(dispatch.containerName, repo);
      } catch {
        /* fall back to last commit below */
      }
      if (!branchMessages.length && status.lastCommitMessage) {
        branchMessages = [status.lastCommitMessage];
      }
      const changes = collectPrChanges(branchMessages, issue.identifier);
      const body = [
        `Implements ${issue.identifier}.`,
        flagged.trim(),
        changes.length ? `### Changes\n${changes.map((b) => `- ${b}`).join("\n")}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      const prUrl = await openPrInContainer(
        dispatch.containerName,
        repo,
        dispatch.branch,
        `${issue.identifier}: ${issue.title}`,
        body,
        ctx.pluginConfig,
      );
      if (prUrl) opened.push({ repo, url: prUrl });
    } catch (err) {
      ctx.api.logger.warn(`[orchestrator] PR failed for ${issue.identifier}/${repo}: ${err}`);
      failures.push(`**${repo}**: ${String(err).slice(0, 200)}`);
    }
  }
  if (opened.length) {
    if (dispatch.agentSessionId && typeof ctx.linearApi.updateSession === "function") {
      await ctx.linearApi.updateSession(dispatch.agentSessionId, {
        addedExternalUrls: opened.map(({ repo, url }) => ({
          label: `${repo} PR`,
          url,
        })),
      }).catch((err) => {
        ctx.api.logger.warn(
          `[orchestrator] could not associate PR(s) with AgentSession ${dispatch.agentSessionId}: ${err}`,
        );
      });
    }
    const caveat = note
      ? `\n\n> ⚠️ Shipped with unresolved self-review findings (carried on the PR for code review):\n> ${note.split("\n").join("\n> ")}`
      : "";
    await sessionThought(ctx, dispatch, `## ✅ Implementation complete\n\nPR(s):\n${opened.map(({ repo, url }) => `- **${repo}**: ${url}`).join("\n")}${caveat}`);
    if (!failures.length) {
      return { success: true, publicationUrls: opened.map(({ url }) => url) };
    }
  }
  if (failures.length) {
    await sessionThought(ctx, dispatch, `## ⚠️ Implementation complete, PR creation failed\n\n${failures.map((f) => `- ${f}`).join("\n")}`);
    return {
      success: false,
      reason: `could not publish every changed repository: ${failures.join("; ")}`,
    };
  }
  ctx.api.logger.warn(`[orchestrator] ${issue.identifier} no pull request URL was produced`);
  emit(ctx, dispatch, { type: "thought", body: "No pull request URL was produced for the committed changes." });
  return { success: false, reason: "committed changes were not published to a pull request" };
}

/**
 * Publish the committed implementation to a PR once the attempt budget is spent,
 * after the self-review attempt budget is spent. Code findings are advisory and
 * ride along on the PR for human review, but repository finalization is a hard
 * gate: dirty or structurally invalid commits are never published.
 * @param ctx - hook context
 * @param dispatch - the active dispatch
 * @param issue - the issue context
 * @param reason - the last blocking reason (self-review or commit-hygiene)
 * @param findings - unresolved self-review findings to attach to the PR
 * @returns the publication result
 */
async function shipImplementation(
  ctx: HookContext,
  dispatch: ActiveDispatch,
  issue: OrchIssue,
  reason: string,
  findings: string,
): Promise<PhaseResult> {
  let repoStatuses: Array<{ repo: string; status: ContainerGitStatus }>;
  try {
    repoStatuses = readRepoStatuses(dispatch);
  } catch (err) {
    return { success: false, reason: `could not verify committed implementation output: ${err}` };
  }
  const readinessError = publicationReadinessError(repoStatuses, issue);
  if (readinessError) {
    return {
      success: false,
      reason: `implementation finalization failed: ${readinessError}`,
      details: findings || undefined,
    };
  }
  // Only committed work is shippable — a PR needs commits ahead of base.
  if (!repoStatuses.some(({ status }) => status.commitsAhead > 0)) {
    return {
      success: false,
      reason: reason || "implementation produced no committed changes to publish",
      details: findings || undefined,
    };
  }
  // Only real self-review findings ride along as a PR note; commit-hygiene
  // reasons are operational, not code review, so they never become a note.
  const note = findings.trim();
  if (note) {
    emit(ctx, dispatch, {
      type: "thought",
      body: "🚢 Self-review still has open findings — shipping anyway; the PR carries them for code review.",
    });
  }
  return openPr(ctx, dispatch, issue, note || undefined);
}

// ---------------------------------------------------------------------------
// Phase: review (Warden / Apex code-review / Proof QA) — gates
// ---------------------------------------------------------------------------

/** The role-specific audit angle appended to the shared workspace prompt. */
function reviewAuditFocus(role: RoleDef): string {
  switch (role.id) {
    case "warden":
      return [
        "Security-gate this change. Fail it ONLY for an exploitable vulnerability that the diff introduces or exposes,",
        "with a concrete attack path an attacker or a lower-privileged user could actually follow: authentication or",
        "authorization bypass, privilege escalation, injection (SQL/NoSQL/command/template), credential or secret",
        "exposure, cross-tenant or cross-environment data access, SSRF, remote code execution, unsafe deserialization,",
        "or a malicious/compromised dependency. Name the attack path in one sentence.",
        "Everything else is NOT a finding and must not be posted: hardening or defense-in-depth suggestions, best",
        "practices, missing logging or audit detail, validation that only affects trusted staff input, correctness,",
        "design, style, tests, or theoretical issues with no reachable path. These rules override any broader",
        "checklist in your guidance.",
      ].join(" ");
    case "proof":
      return "QA this change against the issue's acceptance criteria. Run the test suite. Check edge cases and regressions.";
    case "apex":
    case "apex-reviewer":
      return "Code-review this change for correctness, design, and adherence to project conventions.";
    default:
      return "Review this change.";
  }
}

interface LinkedPullRequestReadiness {
  pullRequest: NonNullable<ActiveDispatch["reviewPullRequests"]>[number];
  readiness: PullRequestMergeReadiness;
}

/** Read live merge readiness for every PR before or after the lead review. */
async function inspectLinkedPullRequestReadiness(
  ctx: HookContext,
  dispatch: ActiveDispatch,
): Promise<LinkedPullRequestReadiness[]> {
  const pullRequests = dispatch.reviewPullRequests ?? [];
  if (!pullRequests.length) throw new Error("no linked pull request is available for merge-readiness review");
  return Promise.all(
    pullRequests.map(async (pullRequest) => ({
      pullRequest,
      readiness: await inspectPullRequestMergeReadiness(
        pullRequest.repository,
        pullRequest.number,
        ctx.pluginConfig,
      ),
    })),
  );
}

/** Render deterministic PR evidence and the independent-verdict requirement. */
function mergeReadinessReviewContext(readiness: LinkedPullRequestReadiness[]): string {
  return [
    "## Independent code review, then final readiness gate",
    ...readiness.map(({ readiness: result }) => result.context),
    [
      "Always complete the substantive code review before considering merge readiness.",
      "Read the entire changed surface and inspect every relevant review comment, including feedback from humans.",
      "Do not stop early, shorten the review, or publish a CI-only verdict because a check is failing or running.",
      "A truncated diff preview is not sufficient evidence for a verdict; inspect the remaining files and relevant code paths.",
      "Report concrete code findings first. Another reviewer's pending approval, change request, or unresolved thread is evidence to inspect, never a reason by itself to REQUEST_CHANGES.",
      "Only when the code would otherwise pass may a remaining final merge-gate finding become the fallback reason to REQUEST_CHANGES.",
      "Checks still running are context and do not postpone review.",
      "Do not wait for another reviewer and do not expose provider field names or aggregate merge-state values in the published review.",
      "The orchestrator re-checks final merge readiness after a passing code verdict.",
    ].join(" "),
  ].join("\n\n");
}

/** Re-fetch and reset every linked PR head in the issue's existing container. */
async function syncReviewSandbox(ctx: HookContext, dispatch: ActiveDispatch): Promise<string | null> {
  const pullRequests = dispatch.reviewPullRequests ?? [];
  if (!pullRequests.length) return null;
  if (!dispatch.containerName) return "no ticket container is available for review";
  for (const pullRequest of pullRequests) {
    const synced = await checkoutPullRequestInContainer(
      dispatch.containerName,
      pullRequest.repoName,
      pullRequest.url,
      pullRequest.number,
      ctx.pluginConfig,
    );
    if (synced.status !== 0) {
      return `could not refresh ${pullRequest.url} in ${pullRequest.repoName}: ${synced.stderr.trim().slice(0, 500)}`;
    }
  }
  return null;
}

/** Detect a denied/missing tool outcome that cannot be treated as a code verdict. */
function reviewInfrastructureFailure(output: string): string | null {
  const compact = output.trim().replace(/\s+/g, " ").slice(-600);
  if (!compact) return null;
  const patterns = [
    /["']?status["']?\s*:\s*["']?(?:declined|approval-unavailable)/i,
    /(?:bash|exec|container_[\w-]+|tool)[^\n]{0,160}\b(?:failed|declined|unavailable|not available)\b/i,
    /No active Linear issue for this session|cannot resolve a container|No container is registered/i,
  ];
  return patterns.some((pattern) => pattern.test(output)) ? compact : null;
}

/**
 * Reconcile an approving reviewer's prior inline findings on every linked PR.
 * The container helper resolves only threads whose root author is the
 * authenticated reviewer App, so human feedback is never closed by automation.
 */
async function reconcileApprovedReviewerThreads(
  ctx: HookContext,
  dispatch: ActiveDispatch,
): Promise<{ resolved: number; error?: string }> {
  if (!dispatch.containerName) {
    return { resolved: 0, error: "no ticket container is available for review-thread reconciliation" };
  }
  let resolved = 0;
  for (const pullRequest of dispatch.reviewPullRequests ?? []) {
    const result = await resolveReviewerThreadsInContainer(
      dispatch.containerName,
      pullRequest.repoName,
      pullRequest.url,
      pullRequest.number,
      ctx.pluginConfig,
    );
    if (result.status !== 0) {
      return {
        resolved,
        error: `${pullRequest.url}: ${result.stderr.trim().slice(0, 500) || "thread reconciliation failed"}`,
      };
    }
    try {
      const payload = JSON.parse(result.stdout) as { resolved?: unknown };
      const count = Number(payload.resolved ?? 0);
      if (!Number.isInteger(count) || count < 0) throw new Error("invalid resolved count");
      resolved += count;
    } catch (err) {
      return {
        resolved,
        error: `${pullRequest.url}: invalid thread reconciliation response (${String(err).slice(0, 200)})`,
      };
    }
  }
  return { resolved };
}

/**
 * Publish one formal verdict for the complete review bundle to every linked PR.
 *
 * Reviewers now publish their OWN reviews from inside the container (agent-driven,
 * like a human — see the workspace prompt), so this orchestrator-side publication
 * is an opt-in FALLBACK only, enabled with `orchestratorPublishesReviews: true`.
 * The verdict GATE is independent of publication, so leaving this off never
 * affects whether a ticket advances.
 */
async function publishReviewBundle(
  ctx: HookContext,
  dispatch: ActiveDispatch,
  reviews: ReviewRecord[],
  failures: Array<{ label: string; result: PhaseResult }>,
): Promise<void> {
  // On the embedded/harness path reviewers self-publish (they hold the reviewer
  // App token in-container), so the orchestrator stays out of the way. On the
  // legacy codex path the reviewer has no token, so the orchestrator publishes.
  // `orchestratorPublishesReviews: true` forces orchestrator publication either way.
  const agentSelfPublishes =
    isCodexHarnessSteeringEnabled(ctx.pluginConfig) && ctx.pluginConfig?.orchestratorPublishesReviews !== true;
  if (agentSelfPublishes) return;
  const pullRequests = dispatch.reviewPullRequests ?? [];
  if (!pullRequests.length || (!reviews.length && !failures.length)) return;
  if (failures.some(({ result }) => result.infrastructureFailure)) return;
  const passed = failures.length === 0 && reviews.every(({ verdict }) => verdict.pass);
  const body = [
    "## Automated review bundle",
    "",
    `**Overall verdict:** ${passed ? "pass" : "fail"}`,
    "",
    ...reviews.flatMap(({ role, verdict }) => [
      `### ${role.label}`,
      "",
      `**Verdict:** ${verdict.pass ? "pass" : "fail"}${verdict.reason ? ` — ${verdict.reason}` : ""}`,
      "",
      verdict.output.trim(),
      "",
    ]),
    ...failures
      .filter(({ result }) => !result.review)
      .flatMap(({ label, result }) => [
        `### ${label}`,
        "",
        `**Verdict:** fail — ${result.reason ?? "review failed"}`,
        "",
      ]),
    "",
    `_Automated review for Linear issue ${dispatch.issueIdentifier}._`,
  ].join("\n").slice(0, 30_000);
  const publicationFailures: string[] = [];
  for (const pullRequest of pullRequests) {
    if (!dispatch.containerName) {
      publicationFailures.push(`${pullRequest.url}: no ticket container`);
      continue;
    }
    const published = await publishPullRequestReviewInContainer(
      dispatch.containerName,
      pullRequest.repoName,
      pullRequest.url,
      body,
      passed,
      ctx.pluginConfig,
    );
    if (published.status !== 0) {
      publicationFailures.push(`${pullRequest.url}: ${published.stderr.trim().slice(0, 300)}`);
    }
  }
  if (!publicationFailures.length) return;

  ctx.api.logger.warn(
    `[orchestrator] ${dispatch.issueIdentifier} GitHub review publication failed: ${publicationFailures.join("; ")}`,
  );
  await sessionThought(
    ctx,
    dispatch,
    `${body}\n\n> GitHub publication failed; preserved in this coding session instead.\n> ${publicationFailures.join("\n> ")}`,
  );
}

/**
 * Run a reviewer and obtain a structured verdict. A backend/tool failure is
 * surfaced directly. If the review is substantive but omitted the required
 * verdict syntax, the same reviewer gets one format-correction turn instead of
 * sending the implementation back through meaningless rework.
 */
async function runStructuredReview(
  ctx: HookContext,
  dispatch: ActiveDispatch,
  issue: OrchIssue,
  role: RoleDef,
  focus: string,
): Promise<StructuredReviewResult> {
  const tag = role.verdictTag ?? "REVIEW";
  const review = await runRole(ctx, dispatch, role, "review", focus, issue);
  if (!review.success) {
    const detail = review.output.trim().slice(-500);
    return {
      pass: false,
      reason: `${role.label} review agent failed${detail ? `: ${detail}` : " without output"}`,
      output: review.output,
      infrastructureFailure: true,
    };
  }

  const verdict = parseReviewVerdict(review.output, tag);
  if (!verdict.reason.startsWith(`no ${tag} verdict`)) return { ...verdict, output: review.output };

  const infrastructureFailure = reviewInfrastructureFailure(review.output);
  if (infrastructureFailure) {
    return {
      pass: false,
      reason: `${role.label} review tooling failed: ${infrastructureFailure}`,
      output: review.output,
      infrastructureFailure: true,
    };
  }

  const correction = await runRole(
    ctx,
    dispatch,
    role,
    "review",
    [
      "Your review completed, but its verdict format was missing or invalid.",
      "Do not repeat the review. Based on your conclusion below, respond with ONLY:",
      `${tag}: pass`,
      `or ${tag}: fail — <one-line reason>`,
      "",
      review.output.slice(-4_000),
    ].join("\n"),
    issue,
  );
  if (!correction.success) {
    const detail = correction.output.trim().slice(-500);
    return {
      pass: false,
      reason: `${role.label} verdict-format retry failed${detail ? `: ${detail}` : " without output"}`,
      output: review.output,
      infrastructureFailure: true,
    };
  }
  const corrected = parseReviewVerdict(correction.output, tag);
  if (!corrected.reason.startsWith(`no ${tag} verdict`)) {
    return { ...corrected, output: review.output };
  }
  const preview = review.output.trim().replace(/\s+/g, " ").slice(-500);
  return {
    pass: false,
    reason: `${role.label} review completed without a structured verdict${preview ? `; output: ${preview}` : ""}`,
    output: review.output,
  };
}

/**
 * Run a single review role for a code-review / QA state. REVIEW-ONLY: reviewers
 * read the change and emit a pass/fail verdict — they NEVER trigger an
 * implementer. In a code-review state only review agents run; the complete
 * configured bundle is collected into one formal GitHub verdict. A gated fail
 * returns the ticket to the configured remediation state.
 * @param gate - true when the phase blocks on failure; false = annotate-only
 */
async function runReviewPhase(
  ctx: HookContext,
  dispatch: ActiveDispatch,
  issue: OrchIssue,
  role: RoleDef,
  gate: boolean,
  resumeGuidance?: string,
  kind: PhaseKind = "review",
): Promise<PhaseResult> {
  const syncFailure = await syncReviewSandbox(ctx, dispatch);
  if (syncFailure) {
    return {
      success: false,
      reason: `${role.label} review sandbox sync failed: ${syncFailure}`,
      details: syncFailure,
      infrastructureFailure: true,
    };
  }
  let mergeReadiness: LinkedPullRequestReadiness[] = [];
  if (role.reviewStyle === "approve") {
    try {
      mergeReadiness = await inspectLinkedPullRequestReadiness(ctx, dispatch);
    } catch (error) {
      return {
        success: false,
        reason: `${role.label} could not inspect live PR merge readiness`,
        details: String(error).slice(0, 1_000),
        infrastructureFailure: true,
      };
    }
  }
  const workspace = buildWorkspacePrompt({
    identifier: dispatch.issueIdentifier,
    repos: (dispatch.containerRepos ?? []).map((r) => ({ name: r, workdir: repoWorkdir(r) })),
    kind,
    reviewStyle: role.reviewStyle,
    publishOnlyBlocking: role.publishOnlyBlocking,
    inlineComments: role.inlineComments,
    verdictTag: role.verdictTag,
    pullRequests: (dispatch.reviewPullRequests ?? []).map((pr) => ({ repoName: pr.repoName, url: pr.url })),
  });
  const focus = [
    workspace,
    reviewAuditFocus(role),
    mergeReadiness.length ? mergeReadinessReviewContext(mergeReadiness) : "",
    resumeGuidance ? `User continuation after pausing: ${resumeGuidance}` : "",
  ].filter(Boolean).join("\n\n");
  const verdict = await runStructuredReview(ctx, dispatch, issue, role, focus);
  if (verdict.pass && role.reviewStyle === "approve") {
    const reconciliation = await reconcileApprovedReviewerThreads(ctx, dispatch);
    if (reconciliation.error) {
      return {
        success: false,
        reason: `${role.label} approved the code but could not reconcile its prior review threads`,
        details: reconciliation.error,
        infrastructureFailure: true,
        review: { role, verdict },
      };
    }
    if (reconciliation.resolved > 0) {
      emit(ctx, dispatch, {
        type: "thought",
        body: `✅ ${role.label} resolved ${reconciliation.resolved} addressed review thread${reconciliation.resolved === 1 ? "" : "s"}.`,
      });
    }
    let postReviewReadiness: LinkedPullRequestReadiness[];
    try {
      postReviewReadiness = await inspectLinkedPullRequestReadiness(ctx, dispatch);
    } catch (error) {
      return {
        success: false,
        reason: `${role.label} approved the code but post-review merge readiness could not be verified`,
        details: String(error).slice(0, 1_000),
        infrastructureFailure: true,
        review: { role, verdict },
      };
    }
    const blocked = postReviewReadiness.filter(({ readiness }) => readiness.blockers.length > 0);
    if (blocked.length) {
      const details = blocked
        .map(({ readiness }) => readiness.context)
        .join("\n\n");
      const body = [
        "Technical readiness review: changes requested.",
        "",
        "The substantive code review passed, but the pull request still has final merge-gate findings:",
        ...blocked.flatMap(({ readiness }) => readiness.blockers.map((blocker) => `- ${blocker}`)),
        "",
        "Resolve these blockers and request review again.",
      ].join("\n");
      const publicationErrors: string[] = [];
      for (const { pullRequest } of blocked) {
        if (!dispatch.containerName) {
          publicationErrors.push(`${pullRequest.url}: no ticket container`);
          continue;
        }
        const published = await publishPullRequestReviewInContainer(
          dispatch.containerName,
          pullRequest.repoName,
          pullRequest.url,
          body,
          false,
          ctx.pluginConfig,
        );
        if (published.status !== 0) {
          publicationErrors.push(`${pullRequest.url}: ${published.stderr.trim().slice(0, 300)}`);
        }
      }
      if (publicationErrors.length) {
        return {
          success: false,
          reason: `${role.label} detected final merge-gate findings but could not publish the corrective review`,
          details: `${details}\n\n${publicationErrors.join("\n")}`,
          infrastructureFailure: true,
          review: { role, verdict },
        };
      }
      const blockedVerdict = {
        ...verdict,
        pass: false,
        reason: "pull request has final merge-gate findings",
        output: `${verdict.output}\n\n${details}`,
      };
      emit(ctx, dispatch, {
        type: "thought",
        body: `❌ ${role.label} final readiness gate — ${blocked.flatMap(({ readiness }) => readiness.blockers).join("; ")}`,
      });
      return {
        success: false,
        reason: `${role.label}: pull request has final merge-gate findings`,
        details,
        review: { role, verdict: blockedVerdict },
      };
    }
  }
  emit(ctx, dispatch, {
    type: "thought",
    body: `${verdict.pass ? "✅" : "❌"} ${role.label} review — ${verdict.pass ? "pass" : "fail"}: ${verdict.reason}`,
  });

  const review = verdict.infrastructureFailure ? undefined : { role, verdict };
  if (verdict.pass) return { success: true, review };
  if (!gate) {
    return { success: true, review, infrastructureFailure: verdict.infrastructureFailure };
  } // annotate-only reviewers never block
  return {
    success: false,
    reason: `${role.label}: ${verdict.reason}`,
    details: verdict.output.trim().slice(-12_000) || undefined,
    review,
    infrastructureFailure: verdict.infrastructureFailure,
  };
}

// ---------------------------------------------------------------------------
// Deterministic state transition + delegate lifecycle
// ---------------------------------------------------------------------------

const QA_GENERATION_TOOLS_DENY = [
  "group:fs",
  "group:web",
  "group:memory",
  "sessions_list",
  "sessions_history",
  "linear_issues",
  "container_exec",
  "container_read_file",
  "container_search_code",
  "container_git_status",
  "container_validate",
  "container_apply_patch",
  "openclawcontainer_exec",
  "openclawcontainer_read_file",
  "openclawcontainer_search_code",
  "openclawcontainer_git_status",
  "openclawcontainer_validate",
  "openclawcontainer_apply_patch",
];

/** Whether a resolved workflow state is the human/code-review handoff. */
function isCodeReviewState(stateName: string): boolean {
  return /\bcode[\s-]*review\b/i.test(stateName);
}

/** Read the committed branch messages used as grounded QA-generation evidence. */
function qaCommitEvidence(dispatch: ActiveDispatch): string {
  if (!dispatch.containerName) throw new Error("the ticket container is unavailable");
  const evidence: string[] = [];
  for (const repo of dispatch.containerRepos ?? []) {
    let messages: string[] = [];
    try {
      messages = containerBranchCommitMessages(dispatch.containerName, repo);
    } catch {
      // Fall through to the already-validated HEAD commit below.
    }
    if (!messages.length) {
      const status = containerGitStatus(dispatch.containerName, repo);
      if (status.lastCommitMessage) messages = [status.lastCommitMessage];
    }
    if (messages.length) {
      evidence.push(`### Repository: ${repo}\n${messages.join("\n\n--- commit ---\n\n")}`);
    }
  }
  if (!evidence.length) throw new Error("no committed implementation evidence was available");
  return evidence.join("\n\n").slice(0, 24_000);
}

/** Ask LilCoder's existing Apex context for a human-facing QA handoff. */
async function generateQaInstructions(
  ctx: HookContext,
  dispatch: ActiveDispatch,
  issue: OrchIssue,
): Promise<string> {
  const evidence = qaCommitEvidence(dispatch);
  const issueBody = removeQaInstructions(issue.description).slice(0, 18_000);
  const system = [
    "You are LilCoder's QA handoff writer.",
    "Generate human-executable QA Instructions from the supplied issue and committed implementation evidence.",
    "Do not call tools and do not change code, Git, Linear, or GitHub. Return only the requested Markdown.",
    "Follow the current Littledata ticket convention exactly:",
    "- Start with `## QA Instructions`.",
    "- Group checks under specific `### <Category>` headings chosen for this change.",
    "- Every category must contain one or more unchecked `- [ ]` items.",
    "- Each item is one Markdown line stating a human action and an observable expected result.",
    "- Keep the checks issue-specific; do not write generic placeholders.",
    "- Include regression/smoke coverage when existing behavior could be affected.",
    "- Include setup, data, integration, observability, or error-path categories only when relevant.",
    "- Never pre-check an item and never use unit-test, lint, build, or source-inspection commands as human QA.",
    "- Use 1-8 concise categories and no prose outside category checklists.",
  ].join("\n");
  let validationFailure = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const message = [
      `Issue ${issue.identifier}: ${issue.title}`,
      issueBody ? `\nIssue body without prior QA instructions:\n${issueBody}` : "",
      `\nCommitted implementation evidence:\n${evidence}`,
      validationFailure
        ? `\nYour prior response was rejected: ${validationFailure}\nReturn a complete corrected section.`
        : "",
    ].filter(Boolean).join("\n");
    const result = await runAgent({
      api: ctx.api,
      agentId: codingLeadAgentId(ctx.pluginConfig),
      // Reuse Apex's implementation context instead of creating another
      // OpenClaw session; the evidence above remains the source of truth.
      sessionId: `linear-impl-${dispatch.issueIdentifier}`,
      message,
      extraSystemPrompt: system,
      readOnly: true,
      toolsDeny: QA_GENERATION_TOOLS_DENY,
      issueIdentifier: dispatch.issueIdentifier,
      streaming: dispatch.agentSessionId
        ? {
            linearApi: ctx.linearApi,
            agentSessionId: dispatch.agentSessionId,
            ephemeralActivity: true,
          }
        : undefined,
      abortKey: dispatch.issueId,
    });
    if (isCancelled(dispatch.issueId)) throw new Error("QA generation was cancelled by the user");
    if (!result.success) {
      validationFailure = result.output || "the QA writer failed";
      continue;
    }
    try {
      return normalizeQaInstructions(result.output);
    } catch (err) {
      validationFailure = err instanceof Error ? err.message : String(err);
      ctx.api.logger.warn(
        `[orchestrator] ${issue.identifier} rejected QA instructions attempt ${attempt + 1}/2: ${validationFailure}`,
      );
    }
  }
  throw new Error(`LilCoder could not produce valid QA Instructions: ${validationFailure}`);
}

/** Generate and persist the terminal QA section before code review. */
async function ensureQaInstructions(
  ctx: HookContext,
  dispatch: ActiveDispatch,
  issue: OrchIssue,
): Promise<void> {
  await sessionThought(
    ctx,
    dispatch,
    "## 🧪 Preparing QA Instructions\n\nLilCoder is deriving the human QA checklist from the committed implementation.",
  );
  const latest = await ctx.linearApi.getIssueDetails(dispatch.issueId);
  const latestDescription = latest.description ?? issue.description ?? "";
  const qa = await generateQaInstructions(ctx, dispatch, {
    ...issue,
    description: latestDescription,
  });
  // Generation is asynchronous. Reread immediately before the write so a
  // human edit or late Linear Asks enrichment is preserved rather than being
  // overwritten by the description snapshot used to ground the model.
  const beforeWrite = await ctx.linearApi.getIssueDetails(dispatch.issueId);
  const description = appendQaInstructions(
    beforeWrite.description ?? latestDescription,
    qa,
  );
  const updated = await ctx.linearApi.updateIssue(dispatch.issueId, { description });
  if (updated === false) throw new Error("Linear rejected the QA Instructions update");
  issue.description = description;
  await sessionThought(
    ctx,
    dispatch,
    `## ✅ QA Instructions added\n\nThe ticket body now ends with ${qa.split("\n").filter((line) => /^- \[ \]/.test(line)).length} categorized QA checks.`,
  );
}

interface TransitionResult {
  success: boolean;
  stateName?: string;
  reason?: string;
  delegateHandoff?: {
    fromOwner: string;
    toOwner: string;
    delegateId: string;
  };
}

async function transitionToTarget(
  ctx: HookContext,
  dispatch: ActiveDispatch,
  issue: OrchIssue,
  targetConfig: StatePlan["onSuccess"],
  outcome: "success" | "failure",
  options: { requireQaInstructions?: boolean; emitActivity?: boolean } = {},
): Promise<TransitionResult> {
  if (!targetConfig) return { success: true };
  if (!moveTicketOnFinish(ctx.pluginConfig)) {
    ctx.api.logger.info(
      `[orchestrator] ${issue.identifier} moveTicketOnFinish=false — leaving ticket in place (${outcome} target ${JSON.stringify(targetConfig)})`,
    );
    return { success: true };
  }
  if (!issue.teamId) return { success: false, reason: "the issue has no team id for state resolution" };
  try {
    const states = await ctx.linearApi.getTeamStates(issue.teamId);
    const target = resolveTargetState(targetConfig, states);
    if (!target) {
      const reason = `no team state matched ${outcome} target ${JSON.stringify(targetConfig)}`;
      ctx.api.logger.warn(`[orchestrator] ${issue.identifier} ${reason}`);
      return { success: false, reason };
    }
    if (
      outcome === "success" &&
      options.requireQaInstructions &&
      qaInstructionsEnabled(ctx.pluginConfig) &&
      isCodeReviewState(target.name)
    ) {
      try {
        await ensureQaInstructions(ctx, dispatch, issue);
      } catch (err) {
        const reason = `QA Instructions best-effort handoff failed: ${err instanceof Error ? err.message : String(err)}`;
        ctx.api.logger.warn(`[orchestrator] ${issue.identifier} ${reason}`);
        await sessionThought(
          ctx,
          dispatch,
          `## ⚠️ QA Instructions need human attention\n\n${reason}. The implementation will still move to Code Review for human verification.`,
        );
      }
    }
    const updateInput: { stateId: string; delegateId?: string } = {
      stateId: target.id,
    };
    const routing = delegateRoutingConfig(ctx.pluginConfig);
    const selfOwner = routing.selfOwner?.trim();
    const toOwner = resolveDelegateOwnerForState(
      routing.stateOwners ?? {},
      target.name,
    );
    const selfDelegateId = selfOwner ? routing.owners?.[selfOwner] : undefined;
    const targetDelegateId = toOwner ? routing.owners?.[toOwner] : undefined;
    // Manual owners (e.g. the coding agent) are only ever delegated by a person.
    const manualTarget = Boolean(
      toOwner &&
        (routing.manualOwners ?? []).some(
          (owner) => owner.trim().toLocaleLowerCase() === toOwner.trim().toLocaleLowerCase(),
        ),
    );
    const delegateHandoff =
      routing.enabled &&
      selfOwner &&
      toOwner &&
      toOwner !== selfOwner &&
      !manualTarget &&
      selfDelegateId &&
      targetDelegateId
        ? {
            fromOwner: selfOwner,
            toOwner,
            delegateId: targetDelegateId,
          }
        : undefined;

    if (delegateHandoff) {
      try {
        const current = await ctx.linearApi.getIssueDetails(dispatch.issueId);
        const currentDelegateId = current.delegate?.id;
        if (currentDelegateId === selfDelegateId) {
          updateInput.delegateId = targetDelegateId;
        } else if (currentDelegateId !== targetDelegateId) {
          ctx.api.logger.warn(
            `[orchestrator] ${issue.identifier} did not overwrite delegate during ${selfOwner} → ${toOwner} handoff; current owner is ${currentDelegateId ?? "unassigned"}`,
          );
        }
      } catch (err) {
        ctx.api.logger.warn(
          `[orchestrator] ${issue.identifier} could not verify delegate before ${selfOwner} → ${toOwner} handoff: ${err}`,
        );
      }
    }

    const updated = await ctx.linearApi.updateIssue(dispatch.issueId, updateInput);
    if (updated === false) {
      throw new Error(`Linear rejected transition to ${target.name}`);
    }
    if (options.emitActivity !== false) {
      await sessionThought(
        ctx,
        dispatch,
        `## ➡️ Moving to **${target.name}**\n\n${outcome === "success" ? "All phases passed." : "Changes were requested."}`,
      );
    }
    ctx.api.logger.info(
      `[orchestrator] ${issue.identifier} → ${target.name}` +
        (updateInput.delegateId && delegateHandoff
          ? ` with atomic ${delegateHandoff.fromOwner} → ${delegateHandoff.toOwner} delegate handoff`
          : ""),
    );
    return {
      success: true,
      stateName: target.name,
      delegateHandoff,
    };
  } catch (err) {
    const reason = `state transition failed: ${String(err).slice(0, 300)}`;
    ctx.api.logger.warn(`[orchestrator] ${reason} for ${issue.identifier}`);
    return { success: false, reason };
  }
}

/** Release the app from Issue.delegate after a terminal workflow outcome. */
async function releaseDelegate(
  ctx: HookContext,
  dispatch: ActiveDispatch,
  plan: StatePlan,
  transition?: TransitionResult,
): Promise<void> {
  if (!unassignSelfOnFinish(ctx.pluginConfig)) {
    ctx.api.logger.info(
      `[orchestrator] ${dispatch.issueIdentifier} unassignSelfOnFinish=false — keeping delegate assigned for end-to-end continuation`,
    );
    return;
  }
  if (plan.clearDelegate === false) return;
  if (transition?.delegateHandoff) {
    ctx.api.logger.info(
      `[orchestrator] ${dispatch.issueIdentifier} preserving ${transition.delegateHandoff.toOwner} delegation after workflow handoff`,
    );
    return;
  }
  if (typeof ctx.linearApi.updateIssue !== "function") {
    ctx.api.logger.warn(`[orchestrator] Linear API cannot release delegate for ${dispatch.issueIdentifier}`);
    return;
  }

  const routing = delegateRoutingConfig(ctx.pluginConfig);
  const selfDelegateId = routing.selfOwner
    ? routing.owners?.[routing.selfOwner]
    : typeof ctx.linearApi.getViewerId === "function"
      ? await ctx.linearApi.getViewerId().catch(() => null)
      : null;
  if (!selfDelegateId) {
    ctx.api.logger.warn(
      `[orchestrator] could not verify this profile's delegate id; preserving current delegate for ${dispatch.issueIdentifier}`,
    );
    return;
  }

  try {
    const current = await ctx.linearApi.getIssueDetails(dispatch.issueId);
    const currentDelegateId = current.delegate?.id;
    if (!currentDelegateId) {
      ctx.api.logger.info(
        `[orchestrator] ${dispatch.issueIdentifier} delegate already released`,
      );
      return;
    }
    if (currentDelegateId !== selfDelegateId) {
      ctx.api.logger.info(
        `[orchestrator] ${dispatch.issueIdentifier} delegate changed during terminal cleanup; preserving ${currentDelegateId}`,
      );
      return;
    }
  } catch (err) {
    ctx.api.logger.warn(
      `[orchestrator] could not verify delegate ownership for ${dispatch.issueIdentifier}; preserving it: ${err}`,
    );
    return;
  }

  await ctx.linearApi.updateIssue(dispatch.issueId, { delegateId: null }).catch((err) => {
    ctx.api.logger.warn(`[orchestrator] delegate release failed for ${dispatch.issueIdentifier}: ${err}`);
  });
}

/** Archive a terminal dispatch so a later manual delegation starts a fresh run. */
async function archiveDispatch(
  ctx: HookContext,
  dispatch: ActiveDispatch,
  status: "done" | "failed",
): Promise<void> {
  if (typeof completeDispatch !== "function") return;
  await completeDispatch(
    dispatch.issueIdentifier,
    {
      tier: dispatch.tier,
      status,
      completedAt: new Date().toISOString(),
      project: dispatch.project,
    },
    ctx.configPath,
  ).catch((err) => {
    ctx.api.logger.warn(`[orchestrator] dispatch archival failed for ${dispatch.issueIdentifier}: ${err}`);
  });
}

/**
 * Persist a reviewer-authored remediation contract before changing workflow
 * state. The next In Progress AgentSession gives these findings to Apex and
 * treats Apex's bounded routing as already approved.
 * @param dispatch - active review dispatch
 * @param label - failing review phase label(s)
 * @param result - combined blocking verdict and findings
 */
function saveReviewRemediation(
  dispatch: ActiveDispatch,
  label: string,
  result: PhaseResult,
): void {
  const findings = [
    `Blocking review phase(s): ${label}`,
    result.reason ? `Summary: ${result.reason}` : "",
    result.details ? `\nComplete findings:\n${result.details.slice(-12_000)}` : "",
  ].filter(Boolean).join("\n");
  savePlanApproval({
    issueId: dispatch.issueId,
    issueIdentifier: dispatch.issueIdentifier,
    agentSessionId: dispatch.agentSessionId,
    sourceAgentSessionId: dispatch.agentSessionId,
    status: "approved",
    kind: "review-remediation",
    reviewFindings: findings,
    rounds: 0,
    createdAt: new Date().toISOString(),
  });
}

/** Remove reviewer transport/pipeline boilerplate from the human-facing findings. */
function conciseReviewFindings(output: string): string {
  return output
    .replace(/^#{1,6}\s+review:[^\n]+\n*/gim, "")
    .replace(/\bPublished (?:a )?request-for-changes review\.\s*/gi, "")
    .replace(/^\s*(?:REVIEW|SECURITY|QA):\s*fail\b\s*(?:—|-|:)?\s*/gim, "")
    .replace(/\s*No files were changed\.\s*/gi, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Resolve a stable, human-facing reviewer name without exposing phase ids. */
function reviewFailureRoleLabel(failure: ReviewFailure): string {
  const reviewedBy = failure.result.review?.role.label;
  if (reviewedBy) return reviewedBy;
  const roleId = failure.label.split(":").at(-1) ?? "";
  return resolveRole(roleId)?.label ?? "Reviewer";
}

/** Join markdown links naturally: one, two, or a comma-separated list. */
function joinMarkdownLinks(links: string[]): string {
  if (links.length < 2) return links[0] ?? "the pull request";
  if (links.length === 2) return `${links[0]} and ${links[1]}`;
  return `${links.slice(0, -1).join(", ")}, and ${links.at(-1)}`;
}

/** Render a concise code-review rejection without leaking pipeline phase names. */
function formatReviewRejection(
  dispatch: ActiveDispatch,
  failures: ReviewFailure[],
  transitionState?: string,
): string {
  const reviewerLabels = [...new Set(failures.map(reviewFailureRoleLabel))];
  const reviewers = reviewerLabels.length === 0
    ? "Reviewer"
    : reviewerLabels.length === 1
    ? reviewerLabels[0]
    : joinMarkdownLinks(reviewerLabels);
  const pullRequests = (dispatch.reviewPullRequests ?? []).map(
    (pullRequest) => `[PR #${pullRequest.number}](${pullRequest.url})`,
  );
  const findings = failures.map((failure) => {
    const body = conciseReviewFindings(
      failure.result.details ?? failure.result.reason ?? "Changes were requested.",
    );
    return failures.length === 1
      ? body
      : `#### ${reviewFailureRoleLabel(failure)}\n\n${body}`;
  }).filter(Boolean).join("\n\n");
  return [
    `## ${reviewers} rejected ${joinMarkdownLinks(pullRequests)}`,
    findings ? `### Findings\n\n${findings}` : "",
    transitionState
      ? `The ticket was returned to **${transitionState}** for remediation.`
      : "The ticket requires remediation before review can continue.",
  ].filter(Boolean).join("\n\n");
}

/**
 * A review that could not run (runner, auth, or tooling failure) is not a
 * verdict. Report it as an error, leave the ticket and its delegation where
 * they are, and record no remediation, so nothing is rejected or reassigned.
 */
async function finishReviewInfrastructureFailure(
  ctx: HookContext,
  dispatch: ActiveDispatch,
  issue: OrchIssue,
  label: string,
  failures: ReviewFailure[],
): Promise<void> {
  const reason = failures
    .filter((failure) => failure.result.infrastructureFailure)
    .map((failure) => failure.result.reason ?? "review could not run")
    .join("; ");
  ctx.api.logger.warn(
    `[orchestrator] ${dispatch.issueIdentifier} review could not run (${label}): ${reason}`,
  );
  await ctx.notify("stuck", {
    identifier: dispatch.issueIdentifier,
    title: issue.title,
    status: "stuck",
    attempt: dispatch.attempt,
    reason,
  }).catch(() => {});
  setStatus(dispatch, `blocked: ${label}`);
  await endSession(
    ctx,
    dispatch,
    "error",
    `## Review could not run\n\n${reason}\n\n` +
      "No verdict was published and the ticket was left where it is. Delegate the reviewer again to retry.",
  );
  await archiveDispatch(ctx, dispatch, "failed");
}

/** Finish a gated workflow failure, preserving findings for the next delegation. */
async function finishFailedPlan(
  ctx: HookContext,
  dispatch: ActiveDispatch,
  plan: StatePlan,
  issue: OrchIssue,
  label: string,
  result: PhaseResult,
  reviewRemediation: boolean = false,
  reviewFailures: ReviewFailure[] = [],
): Promise<void> {
  // Persist before the state mutation: with retained delegation, the In
  // Progress webhook can create the remediation AgentSession immediately.
  if (reviewRemediation) saveReviewRemediation(dispatch, label, result);
  let reason = result.reason ?? "phase failed";
  const transition = await transitionToTarget(
    ctx,
    dispatch,
    issue,
    plan.onFailure ?? null,
    "failure",
    { emitActivity: !reviewRemediation },
  );
  if (!transition.success && transition.reason) {
    reason = `${reason}\n\nWorkflow transition warning: ${transition.reason}`;
  }
  const findings = result.details
    ? `\n\n## Review findings\n\n${result.details.slice(-8_000)}`
    : "";
  const reviewRejection = reviewRemediation
    ? formatReviewRejection(dispatch, reviewFailures, transition.stateName)
    : null;
  if (!reviewRejection) {
    await sessionThought(
      ctx,
      dispatch,
      `## ⛔ Blocked at ${label}\n\n${reason}${findings}\n\n` +
        (transition.stateName
          ? `The ticket was returned to **${transition.stateName}** for remediation.`
          : "The ticket requires remediation before this workflow can continue."),
    );
  }
  await ctx.notify("stuck", {
    identifier: dispatch.issueIdentifier,
    title: issue.title,
    status: "stuck",
    attempt: dispatch.attempt,
    reason,
  }).catch(() => {});
  setStatus(dispatch, `blocked: ${label}`);
  await endSession(
    ctx,
    dispatch,
    "response",
    reviewRejection
      ?? (`⛔ Blocked at ${label}: ${reason}${findings}\n\n` +
        (transition.stateName
          ? `Moved to ${transition.stateName}. Delegate the coding agent again when you want remediation to start.`
          : "Delegate the agent again when you want to retry.")),
  );
  await releaseDelegate(ctx, dispatch, plan, transition);
  await archiveDispatch(ctx, dispatch, "failed");
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Run a resolved state plan for a dispatch. Executes phases in order; on the
 * first gated failure it moves to the configured onFailure state; on full
 * success it advances to onSuccess. Both terminal paths complete the Linear
 * session, release the delegate (unless disabled), and archive the dispatch.
 * @param ctx - hook context (api, linearApi, notify, config, configPath)
 * @param dispatch - the active dispatch (worktree, session, attempt)
 * @param plan - the resolved state plan
 */
export async function runStatePlan(
  ctx: HookContext,
  dispatch: ActiveDispatch,
  plan: StatePlan,
  options: StatePlanRunOptions = {},
): Promise<void> {
  const details = await ctx.linearApi.getIssueDetails(dispatch.issueId).catch(() => null);
  const issue: OrchIssue = {
    id: dispatch.issueId,
    identifier: dispatch.issueIdentifier,
    title: details?.title ?? dispatch.issueTitle ?? dispatch.issueIdentifier,
    description: details?.description,
    teamId: details?.team?.id,
  };
  const planApproval = getPlanApproval(dispatch.issueId);
  const reviewRemediation =
    planApproval?.kind === "review-remediation" &&
    planApproval.status === "approved";

  // A resumed turn deliberately clears the STOP flag while retaining the same
  // Linear session, OpenClaw session ids, repos, and container.
  clearCancel(dispatch.issueId);
  const startPhaseIndex = options.resume && typeof dispatch.phaseIndex === "number"
    ? Math.min(Math.max(dispatch.phaseIndex, 0), Math.max(plan.phases.length - 1, 0))
    : 0;
  await updateDispatchProgress(
    dispatch.issueIdentifier,
    { status: "working", phaseIndex: startPhaseIndex, pausedAt: null },
    ctx.configPath,
  ).catch((err) => {
    ctx.api.logger.warn(`[orchestrator] could not persist resume state for ${issue.identifier}: ${err}`);
  });
  ensureManifest(dispatch);
  setStatus(dispatch, options.resume ? "resuming" : "orchestrating");
  ctx.api.logger.info(
    `[orchestrator] ${issue.identifier} plan=${plan.stateLabel} phases=${plan.phases.map((p) => phaseAgentId(p) ?? p.type).join(",")}`,
  );

  // Native Linear AgentSession checklist. Apex's checklist remains hidden until
  // its LLM-authored specialist assignments have passed validation. Specialist
  // rows then flip live through the native subagent lifecycle hooks.
  const sessionPlan = createSessionPlan(dispatch.issueIdentifier, {
    linearApi: ctx.linearApi,
    agentSessionId: dispatch.agentSessionId,
    enabled: agentPlansEnabled(ctx.pluginConfig),
    logger: ctx.api.logger,
  });
  sessionPlan.initPhases(plan.phases.map(phaseLabel));
  const apexPhaseIndex = plan.phases.findIndex((phase) => phase.type === "plan-implement");
  if (apexPhaseIndex >= 0) sessionPlan.configureApexOrchestration(apexPhaseIndex);
  // On resume, phases before the resume point already completed.
  for (let i = 0; i < startPhaseIndex; i++) sessionPlan.setPhaseStatus(i, "completed");
  // Before Apex has formulated the breakdown, flush is intentionally a no-op;
  // the session must not expose an orchestrator-authored placeholder plan.
  await sessionPlan.flush();
  // A pause (STOP / plan-approval) keeps the plan for the resuming run; only a
  // terminal outcome disposes it.
  let paused = false;

  try {
    const reviewFailures: Array<{ label: string; result: PhaseResult }> = [];
    const reviewRecords: ReviewRecord[] = [];
    const publicationUrls: string[] = [];
    for (let phaseIndex = startPhaseIndex; phaseIndex < plan.phases.length; phaseIndex++) {
      const phase = plan.phases[phaseIndex];
      dispatch.phaseIndex = phaseIndex;
      await updateDispatchProgress(
        dispatch.issueIdentifier,
        { status: "working", phaseIndex, pausedAt: null },
        ctx.configPath,
      ).catch((err) => {
        ctx.api.logger.warn(`[orchestrator] could not persist phase ${phaseIndex} for ${issue.identifier}: ${err}`);
      });
      // Honor a STOP requested between phases — bail cleanly, don't advance.
      if (isCancelled(dispatch.issueId)) {
        setStatus(dispatch, "cancelled");
        await updateDispatchProgress(
          dispatch.issueIdentifier,
          { status: "paused", phaseIndex, pausedAt: new Date().toISOString() },
          ctx.configPath,
        ).catch(() => {});
        paused = true;
        return;
      }
      sessionPlan.setPhaseStatus(phaseIndex, "inProgress");
      await sessionPlan.flush();
      const result = await runPhase(
        ctx,
        dispatch,
        issue,
        phase,
        phaseIndex === startPhaseIndex ? options.resumeGuidance : undefined,
      );
      if (result.reason === "halted") {
        setStatus(dispatch, "cancelled");
        await updateDispatchProgress(
          dispatch.issueIdentifier,
          { status: "paused", phaseIndex, pausedAt: new Date().toISOString() },
          ctx.configPath,
        ).catch(() => {});
        paused = true;
        return;
      }
      if (result.review) reviewRecords.push(result.review);
      if (result.publicationUrls?.length) publicationUrls.push(...result.publicationUrls);
      if (!result.success) {
        if (result.awaitingExternal) {
          sessionPlan.setPhaseStatus(phaseIndex, "pending");
          await sessionPlan.flush();
          const pausedAt = new Date().toISOString();
          await updateDispatchProgress(
            dispatch.issueIdentifier,
            { status: "paused", phaseIndex, pausedAt },
            ctx.configPath,
          ).catch(() => {});
          setStatus(dispatch, "waiting for PR checks");
          if (dispatch.agentSessionId) {
            await ctx.linearApi.emitActivity(dispatch.agentSessionId, {
              type: "elicitation",
              body:
                `## ⏳ Waiting for required PR checks\n\n${result.details ?? result.reason}\n\n` +
                "The ticket remains in Code Review. Reply **recheck** after the checks settle; no remediation was started.",
            }).catch(() => {});
          }
          paused = true;
          return;
        }
        sessionPlan.setPhaseStatus(phaseIndex, "canceled");
        sessionPlan.setPhaseAssignmentsStatus(phaseIndex, "canceled");
        await sessionPlan.flush();
        const label = phaseAgentId(phase) ? `${phase.type}:${phaseAgentId(phase)}` : phase.type;
        const nextPhase = plan.phases[phaseIndex + 1];
        if (phase.type === "review") {
          reviewFailures.push({ label, result });
          // Run the complete configured review bundle (e.g. Warden + Apex) so
          // one delegation produces all actionable findings in one pass, but
          // never run an approving reviewer after a gated failure: it publishes
          // its own APPROVE and could approve over the blocking finding.
          const nextPhaseApproves = nextPhase?.type === "review"
            && resolveRole(phaseAgentId(nextPhase) ?? "")?.reviewStyle === "approve";
          if (nextPhase?.type === "review" && !nextPhaseApproves) continue;
          if (reviewFailures.some((failure) => failure.result.infrastructureFailure)) {
            await finishReviewInfrastructureFailure(
              ctx,
              dispatch,
              issue,
              reviewFailures.map((failure) => failure.label).join(" + "),
              reviewFailures,
            );
            return;
          }
          await publishReviewBundle(ctx, dispatch, reviewRecords, reviewFailures);
          const combined: PhaseResult = {
            success: false,
            reason: reviewFailures
              .map((failure) => failure.result.reason ?? "review failed")
              .join("; "),
            details: reviewFailures
              .map((failure) => failure.result.details ?? failure.result.reason ?? "review failed")
              .join("\n\n"),
          };
          await finishFailedPlan(
            ctx,
            dispatch,
            plan,
            issue,
            reviewFailures.map((failure) => failure.label).join(" + "),
            combined,
            true,
            reviewFailures,
          );
          return;
        }
        await finishFailedPlan(ctx, dispatch, plan, issue, label, result);
        return;
      }
      sessionPlan.setPhaseStatus(phaseIndex, "completed");
      // A passed phase means every specialist under it finished — mark them (and
      // their steps) completed, covering any subagent whose lifecycle hook was
      // missed and the direct-codex path (which has no per-specialist signal).
      sessionPlan.setPhaseAssignmentsStatus(phaseIndex, "completed");
      await sessionPlan.flush();
      const nextPhase = plan.phases[phaseIndex + 1];
      if (phase.type === "review" && nextPhase?.type !== "review") {
        await publishReviewBundle(ctx, dispatch, reviewRecords, reviewFailures);
      }
      if (phase.type === "review" && reviewFailures.length && nextPhase?.type !== "review") {
        if (reviewFailures.some((failure) => failure.result.infrastructureFailure)) {
          await finishReviewInfrastructureFailure(
            ctx,
            dispatch,
            issue,
            reviewFailures.map((failure) => failure.label).join(" + "),
            reviewFailures,
          );
          return;
        }
        const combined: PhaseResult = {
          success: false,
          reason: reviewFailures
            .map((failure) => failure.result.reason ?? "review failed")
            .join("; "),
          details: reviewFailures
            .map((failure) => failure.result.details ?? failure.result.reason ?? "review failed")
            .join("\n\n"),
        };
        await finishFailedPlan(
          ctx,
          dispatch,
          plan,
          issue,
          reviewFailures.map((failure) => failure.label).join(" + "),
          combined,
          true,
          reviewFailures,
        );
        return;
      }
      if (phase.type === "review" && nextPhase?.type !== "review") {
        reviewRecords.length = 0;
        reviewFailures.length = 0;
      }
    }

    if (plan.onSuccess && publicationUrls.length) {
      const published = await waitForLinearPullRequestPublication(
        ctx,
        dispatch.issueId,
        [...new Set(publicationUrls)],
      );
      if (!published) {
        const reason =
          "the pull request was created, but Linear did not confirm its attachment before the publication timeout";
        ctx.api.logger.warn(`[orchestrator] ${issue.identifier} ${reason}; leaving ticket in place`);
        setStatus(dispatch, "error");
        await endSession(
          ctx,
          dispatch,
          "error",
          `Implementation passed and the PR was created, but ${reason}. The ticket was not moved.`,
        );
        await releaseDelegate(ctx, dispatch, plan);
        await archiveDispatch(ctx, dispatch, "failed");
        return;
      }
    }

    const transition = await transitionToTarget(
      ctx,
      dispatch,
      issue,
      plan.onSuccess,
      "success",
      {
        requireQaInstructions: plan.phases.some((phase) => phase.type === "plan-implement"),
      },
    );
    if (!transition.success) {
      const reason = transition.reason ?? "workflow state transition failed";
      setStatus(dispatch, "error");
      await endSession(ctx, dispatch, "error", `Implementation/review passed, but ${reason}.`);
      await releaseDelegate(ctx, dispatch, plan);
      await archiveDispatch(ctx, dispatch, "failed");
      return;
    }
    setStatus(dispatch, "done");
    await ctx.notify("audit_pass", {
      identifier: dispatch.issueIdentifier,
      title: issue.title,
      status: "done",
      attempt: dispatch.attempt,
    }).catch(() => {});
    await endSession(
      ctx,
      dispatch,
      "response",
      statePlanCompletionMessage(plan, {
        reviewRemediation,
        movedTo: transition.stateName,
      }),
    );
    await releaseDelegate(ctx, dispatch, plan, transition);
    await archiveDispatch(ctx, dispatch, "done");
  } catch (err) {
    if (isCancelled(dispatch.issueId)) {
      const phaseIndex = dispatch.phaseIndex ?? startPhaseIndex;
      setStatus(dispatch, "cancelled");
      await updateDispatchProgress(
        dispatch.issueIdentifier,
        { status: "paused", phaseIndex, pausedAt: new Date().toISOString() },
        ctx.configPath,
      ).catch((persistErr) => {
        ctx.api.logger.warn(
          `[orchestrator] could not preserve cancelled dispatch ${issue.identifier}: ${persistErr}`,
        );
      });
      paused = true;
      return;
    }
    ctx.api.logger.error(`[orchestrator] ${issue.identifier} unexpected error: ${err}`);
    setStatus(dispatch, "error");
    await endSession(ctx, dispatch, "error", `The pipeline hit an unexpected error: ${String(err).slice(0, 400)}`);
    await releaseDelegate(ctx, dispatch, plan);
    await archiveDispatch(ctx, dispatch, "failed");
  } finally {
    // Keep the plan across a pause (the resuming run reuses it); drop it only
    // once the run reaches a terminal outcome.
    if (!paused) disposeSessionPlan(dispatch.issueIdentifier);
  }
}

/**
 * Emit the terminal Linear activity that ENDS the agent turn. Without this the
 * session shows "active" forever. `response` closes a normal turn (success or a
 * clean block); `error` marks a failed turn.
 * @param ctx - hook context
 * @param dispatch - the active dispatch (for the agent session id)
 * @param type - "response" for a normal end, "error" for a failure
 * @param body - the closing message shown in the session
 */
async function endSession(
  ctx: HookContext,
  dispatch: ActiveDispatch,
  type: "response" | "error",
  body: string,
): Promise<void> {
  if (!dispatch.agentSessionId) return;
  await ctx.linearApi.emitActivity(dispatch.agentSessionId, { type, body }).catch((err) => {
    ctx.api.logger.warn(`[orchestrator] terminal ${type} emit failed for ${dispatch.issueIdentifier}: ${err}`);
  });
}

/** Dispatch a single plan phase to its handler. */
async function runPhase(
  ctx: HookContext,
  dispatch: ActiveDispatch,
  issue: OrchIssue,
  phase: PlanPhase,
  resumeGuidance?: string,
): Promise<PhaseResult> {
  if (phase.type === "plan-implement") {
    return runImplementPhase(ctx, dispatch, issue, resumeGuidance);
  }
  if (phase.type === "review") {
    const agentId = phaseAgentId(phase);
    const role = agentId ? resolveRole(agentId) : undefined;
    if (!role) return { success: false, reason: `unknown review agent "${agentId}"` };
    return runReviewPhase(ctx, dispatch, issue, role, phase.gate !== false, resumeGuidance, phaseKind(phase));
  }
  if (phase.type === "product") {
    const agentId = phaseAgentId(phase);
    const role = agentId ? resolveRole(agentId) : undefined;
    if (!role) return { success: false, reason: `unknown product agent "${agentId}"` };
    const focus =
      role.id === "helm"
        ? "Turn this feature idea into a crisp product brief with goals, scope, and acceptance criteria."
        : "Define the metrics, funnels, and measurement plan for this feature.";
    const productFocus = [focus, resumeGuidance ? `User continuation after pausing: ${resumeGuidance}` : ""]
      .filter(Boolean)
      .join("\n\n");
    const { success, output } = await runRole(ctx, dispatch, role, "product", productFocus, issue);
    if (success) await sessionThought(ctx, dispatch, `## 📄 ${role.label}\n\n${output.slice(0, 4000)}`);
    return { success };
  }
  return { success: false, reason: `unknown phase type "${(phase as PlanPhase).type}"` };
}

/** Outcome of a review run that has no Linear issue behind it. */
export interface StandaloneReviewOutcome {
  /** pass/fail are real verdicts; error means the review could not run. */
  status: "pass" | "fail" | "error";
  /** Verdict per role id, e.g. { warden: "pass", "apex-reviewer": "fail — …" }. */
  verdicts: Record<string, string>;
  summary: string;
}

/**
 * Run a review-only plan (e.g. Warden then Apex Reviewer) against the pull
 * requests prepared in `dispatch`, with no Linear session, transitions or
 * dispatch-state writes. Role prompts and publication policy are identical to
 * the ticketed Code Review path: reviewers self-publish on GitHub, and an
 * approving reviewer never runs after a gated failure.
 * @param ctx - hook context; its linearApi is never used by this path
 * @param dispatch - synthetic dispatch carrying the container and PR targets
 * @param issue - synthetic issue context shown to the reviewers
 * @param plan - a plan whose phases are all review phases
 * @returns per-role verdicts and a short summary
 */
export async function runStandaloneReview(
  ctx: HookContext,
  dispatch: ActiveDispatch,
  issue: OrchIssue,
  plan: StatePlan,
): Promise<StandaloneReviewOutcome> {
  const verdicts: Record<string, string> = {};
  const reviewRecords: ReviewRecord[] = [];
  const reviewFailures: Array<{ label: string; result: PhaseResult }> = [];
  for (let phaseIndex = 0; phaseIndex < plan.phases.length; phaseIndex++) {
    const phase = plan.phases[phaseIndex];
    const agentId = phaseAgentId(phase);
    const role = agentId ? resolveRole(agentId) : undefined;
    if (phase.type !== "review" || !role) {
      return {
        status: "error",
        verdicts,
        summary: `The review plan contains a non-review phase (${phase.type}${agentId ? `:${agentId}` : ""}).`,
      };
    }
    const result = await runReviewPhase(ctx, dispatch, issue, role, phase.gate !== false, undefined, phaseKind(phase));
    if (result.review) reviewRecords.push(result.review);
    if (result.infrastructureFailure && !result.success) {
      return {
        status: "error",
        verdicts,
        summary: `${role.label} could not run: ${(result.reason ?? "unknown failure").slice(0, 600)}`,
      };
    }
    verdicts[role.id] = result.success ? "pass" : `fail — ${(result.reason ?? "review failed").slice(0, 300)}`;
    if (!result.success) {
      reviewFailures.push({ label: `${phase.type}:${role.id}`, result });
      const nextPhase = plan.phases[phaseIndex + 1];
      const nextPhaseApproves = nextPhase?.type === "review"
        && resolveRole(phaseAgentId(nextPhase) ?? "")?.reviewStyle === "approve";
      if (nextPhase?.type === "review" && !nextPhaseApproves) continue;
      break;
    }
  }
  await publishReviewBundle(ctx, dispatch, reviewRecords, reviewFailures);
  const failed = reviewFailures.length > 0;
  const lines = Object.entries(verdicts).map(([roleId, verdict]) => `${resolveRole(roleId)?.label ?? roleId}: ${verdict}`);
  const skipped = plan.phases
    .map((phase) => phaseAgentId(phase))
    .filter((roleId): roleId is string => Boolean(roleId) && !(roleId! in verdicts))
    .map((roleId) => `${resolveRole(roleId)?.label ?? roleId}: skipped after a blocking finding`);
  return {
    status: failed ? "fail" : "pass",
    verdicts,
    summary: [...lines, ...skipped].join("\n"),
  };
}
