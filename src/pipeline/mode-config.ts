/**
 * mode-config.ts — per-profile capability gating.
 *
 * A single OpenClaw profile runs the Linear plugin for one Linear app. Two
 * capabilities are gated independently so the same plugin can serve either role:
 *
 *   - coding        : delegation/assignment → the specialist pipeline.
 *   - conversational: @mention → an agent session that replies (Slack-style).
 *
 * Typical split:
 *   - coding gateway (LilCoder app) → { coding.enabled: true, conversational: { enabled: true, role: "development" } }
 *   - main gateway (LilAgent app)   → { coding.enabled: false, conversational: { enabled: true, role: "company" } }
 *
 * Each block carries `enabled` plus room to grow its own settings. Both default
 * ON so existing single-app installs keep working until an operator opts a
 * capability out. (Sub-settings choose their own defaults — e.g. conversational
 * `commentReply` defaults OFF, since the session response already posts a comment.)
 */

/** Coding pipeline settings (delegation/assignment → specialist agents). */
export interface CodingModeConfig {
  enabled?: boolean;
  [key: string]: unknown;
}

/** Conversational settings (@mention → session reply). Extend over time. */
export interface ConversationalModeConfig {
  enabled?: boolean;
  /** Agent id that answers @mentions; falls back to the plugin default agent. */
  agentId?: string;
  /** Responsibility boundary enforced for direct mentions on this profile. */
  role?: "company" | "development";
  /**
   * Logical delegateRouting owners for cross-profile redirection. A company
   * profile normally maps company -> triage and development -> delivery.
   */
  redirectOwners?: Partial<Record<"company" | "development", string>>;
  /** Shared durable mailbox used while Linear creates the target app's session. */
  handoffPath?: string;
  /** Optional Markdown system prompt. Shipped role defaults are used when omitted. */
  systemPromptPath?: string;
  /** Extra tool names denied only during conversational turns. */
  extraToolsDeny?: string[];
  /**
   * Keep the host shell available to the conversational agent. This is opt-in
   * because shell access can mutate the host even when direct file-edit tools
   * are denied. Enable it only for a trusted agent whose read-only operational
   * skills require shell commands (for example shop-health-check + mongosh).
   */
  allowHostRuntime?: boolean;
  /**
   * Opt back into DUAL output — post the final answer as a separate issue
   * comment in addition to the session `response` activity. Default OFF: a
   * `response` activity already auto-creates the threaded comment (per Linear's
   * agent best practices), so mirroring it manually duplicates the message.
   */
  commentReply?: boolean;
  [key: string]: unknown;
}

/** Triage settings (delegation → evidence gathering and delivery handoff). */
export interface TriageModeConfig {
  enabled?: boolean;
  /** Agent id that handles triage delegations. Defaults to `sift`. */
  agentId?: string;
  /**
   * Workflow-state names where a delegation may run Sift. Matching is
   * case-insensitive and defaults to only `Triage`.
   */
  stateNames?: string[];
  /**
   * Briefly wait before the first intake read so Linear Asks enrichments such
   * as customer requests, attachments, and Triage Intelligence can settle.
   * Defaults to 5 seconds and is capped at 60 seconds.
   */
  contextSettleMs?: number;
  /** Mirror a successful Sift result to Linear's synced Slack thread. */
  mirrorToSyncedSlackThread?: boolean;
  /** Release this app from Issue.delegate after successful triage. Defaults true. */
  clearDelegateOnFinish?: boolean;
  [key: string]: unknown;
}

/** Whether the coding pipeline is active on this profile. Default ON. */
export function codingEnabled(cfg?: Record<string, unknown>): boolean {
  return (cfg?.coding as CodingModeConfig | undefined)?.enabled !== false;
}

/** Whether conversational @mention replies are active on this profile. Default ON. */
export function conversationalEnabled(cfg?: Record<string, unknown>): boolean {
  return (cfg?.conversational as ConversationalModeConfig | undefined)?.enabled !== false;
}

/** The conversational settings block (never null). */
export function conversationalConfig(cfg?: Record<string, unknown>): ConversationalModeConfig {
  return (cfg?.conversational as ConversationalModeConfig | undefined) ?? {};
}

/** The responsibility boundary for this conversational profile, if configured. */
export function conversationalRole(
  cfg?: Record<string, unknown>,
): "company" | "development" | undefined {
  const role = conversationalConfig(cfg).role;
  return role === "company" || role === "development" ? role : undefined;
}

/** Logical delegate owner for a responsibility domain. */
export function conversationalRedirectOwner(
  cfg: Record<string, unknown> | undefined,
  role: "company" | "development",
): string | undefined {
  const owner = conversationalConfig(cfg).redirectOwners?.[role];
  return typeof owner === "string" && owner.trim() ? owner.trim() : undefined;
}

/** Shared cross-profile conversation mailbox path. */
export function conversationalHandoffPath(
  cfg?: Record<string, unknown>,
): string | undefined {
  const value = conversationalConfig(cfg).handoffPath;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Additional tool names denied for this profile's conversational turns. */
export function conversationalExtraToolsDeny(
  cfg?: Record<string, unknown>,
): string[] {
  const value = conversationalConfig(cfg).extraToolsDeny;
  return Array.isArray(value)
    ? [...new Set(value.filter((tool): tool is string => typeof tool === "string" && tool.trim().length > 0))]
    : [];
}

/** Whether delegated-ticket triage is active on this profile. Default OFF. */
export function triageEnabled(cfg?: Record<string, unknown>): boolean {
  return (cfg?.triage as TriageModeConfig | undefined)?.enabled === true;
}

/** The triage settings block (never null). */
export function triageConfig(cfg?: Record<string, unknown>): TriageModeConfig {
  return (cfg?.triage as TriageModeConfig | undefined) ?? {};
}

/** Whether the current workflow state is allowed to launch delegated triage. */
export function triageStateEnabled(
  cfg: Record<string, unknown> | undefined,
  stateName: string | null | undefined,
): boolean {
  if (!stateName) return false;
  const configured = triageConfig(cfg).stateNames;
  const allowed = Array.isArray(configured)
    ? configured.filter((name): name is string => typeof name === "string" && name.trim().length > 0)
    : [];
  const stateNames = allowed.length > 0 ? allowed : ["Triage"];
  const wanted = stateName.trim().toLocaleLowerCase();
  return stateNames.some((name) => name.trim().toLocaleLowerCase() === wanted);
}

/** Delay used before Sift reads the final intake snapshot. */
export function triageContextSettleMs(cfg?: Record<string, unknown>): number {
  const value = triageConfig(cfg).contextSettleMs;
  if (typeof value !== "number" || !Number.isFinite(value)) return 5_000;
  return Math.max(0, Math.min(60_000, value));
}

/** Whether Sift should mirror its final result to an existing synced Slack thread. */
export function triageSlackMirrorEnabled(cfg?: Record<string, unknown>): boolean {
  return triageConfig(cfg).mirrorToSyncedSlackThread === true;
}

/** Whether successful delegated triage should release this app from the issue. */
export function triageClearDelegateOnFinish(cfg?: Record<string, unknown>): boolean {
  return triageConfig(cfg).clearDelegateOnFinish !== false;
}

/**
 * Whether to DUAL-post a conversational reply as a separate issue comment on top
 * of the AgentSession `response` activity. Default OFF: the response activity
 * already auto-creates the threaded comment, so a manual mirror duplicates it.
 * Opt in only when a profile genuinely needs a second copy.
 * @param cfg - plugin config
 * @returns true when the answer should also be mirrored to a manual comment
 */
export function conversationalCommentReply(cfg?: Record<string, unknown>): boolean {
  return conversationalConfig(cfg).commentReply === true;
}

/**
 * Whether a trusted conversational agent may use host runtime tools such as
 * shell execution. Direct file-edit tools remain denied by the webhook runner.
 * @param cfg - plugin config
 * @returns true when host runtime access was explicitly enabled
 */
export function conversationalHostRuntimeEnabled(cfg?: Record<string, unknown>): boolean {
  return conversationalConfig(cfg).allowHostRuntime === true;
}
