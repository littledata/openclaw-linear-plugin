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
/** Whether the coding pipeline is active on this profile. Default ON. */
export function codingEnabled(cfg) {
    return cfg?.coding?.enabled !== false;
}
/** Whether conversational @mention replies are active on this profile. Default ON. */
export function conversationalEnabled(cfg) {
    return cfg?.conversational?.enabled !== false;
}
/** The conversational settings block (never null). */
export function conversationalConfig(cfg) {
    return cfg?.conversational ?? {};
}
/** The responsibility boundary for this conversational profile, if configured. */
export function conversationalRole(cfg) {
    const role = conversationalConfig(cfg).role;
    return role === "company" || role === "development" ? role : undefined;
}
/** Logical delegate owner for a responsibility domain. */
export function conversationalRedirectOwner(cfg, role) {
    const owner = conversationalConfig(cfg).redirectOwners?.[role];
    return typeof owner === "string" && owner.trim() ? owner.trim() : undefined;
}
/** Shared cross-profile conversation mailbox path. */
export function conversationalHandoffPath(cfg) {
    const value = conversationalConfig(cfg).handoffPath;
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
/** Additional tool names denied for this profile's conversational turns. */
export function conversationalExtraToolsDeny(cfg) {
    const value = conversationalConfig(cfg).extraToolsDeny;
    return Array.isArray(value)
        ? [...new Set(value.filter((tool) => typeof tool === "string" && tool.trim().length > 0))]
        : [];
}
/** Whether delegated-ticket triage is active on this profile. Default OFF. */
export function triageEnabled(cfg) {
    return cfg?.triage?.enabled === true;
}
/** The triage settings block (never null). */
export function triageConfig(cfg) {
    return cfg?.triage ?? {};
}
/** Whether the current workflow state is allowed to launch delegated triage. */
export function triageStateEnabled(cfg, stateName) {
    if (!stateName)
        return false;
    const configured = triageConfig(cfg).stateNames;
    const allowed = Array.isArray(configured)
        ? configured.filter((name) => typeof name === "string" && name.trim().length > 0)
        : [];
    const stateNames = allowed.length > 0 ? allowed : ["Triage"];
    const wanted = stateName.trim().toLocaleLowerCase();
    return stateNames.some((name) => name.trim().toLocaleLowerCase() === wanted);
}
/** Delay used before Sift reads the final intake snapshot. */
export function triageContextSettleMs(cfg) {
    const value = triageConfig(cfg).contextSettleMs;
    if (typeof value !== "number" || !Number.isFinite(value))
        return 5_000;
    return Math.max(0, Math.min(60_000, value));
}
/** Whether Sift should mirror its final result to an existing synced Slack thread. */
export function triageSlackMirrorEnabled(cfg) {
    return triageConfig(cfg).mirrorToSyncedSlackThread === true;
}
/** Whether successful delegated triage should release this app from the issue. */
export function triageClearDelegateOnFinish(cfg) {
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
export function conversationalCommentReply(cfg) {
    return conversationalConfig(cfg).commentReply === true;
}
/**
 * Whether a trusted conversational agent may use host runtime tools such as
 * shell execution. Direct file-edit tools remain denied by the webhook runner.
 * @param cfg - plugin config
 * @returns true when host runtime access was explicitly enabled
 */
export function conversationalHostRuntimeEnabled(cfg) {
    return conversationalConfig(cfg).allowHostRuntime === true;
}
