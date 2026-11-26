import { jsonResult } from "openclaw/plugin-sdk/core";
import { LinearAgentApi, resolveLinearToken } from "../api/linear-api.js";
import { isValidIssueId } from "../infra/validation.js";
import { clearCodingSessionHandoff, getCodingSessionHandoff, normalizeManagedBranch, saveCodingSessionHandoff, } from "../pipeline/coding-session-handoff.js";
import { getActiveDispatch, readDispatchState } from "../pipeline/dispatch-state.js";
import { delegateRoutingConfig } from "../pipeline/delegate-routing.js";
function managementConfig(pluginConfig) {
    return pluginConfig?.codingSessionManagement ?? {};
}
function buildApi(pluginConfig) {
    const tokenInfo = resolveLinearToken(pluginConfig);
    if (!tokenInfo.accessToken) {
        throw new Error("No Linear access token configured. Run: openclaw openclaw-linear auth");
    }
    return new LinearAgentApi(tokenInfo.accessToken, {
        refreshToken: tokenInfo.refreshToken,
        expiresAt: tokenInfo.expiresAt,
    });
}
export { normalizeManagedBranch } from "../pipeline/coding-session-handoff.js";
/** Create the LilAgent coding-session management tool. */
export function createCodingSessionsTool(api, ctx) {
    const pluginConfig = api.pluginConfig;
    return {
        name: "coding_sessions",
        label: "Coding Sessions",
        description: "Delegate bounded coding work from LilAgent to LilCoder and create its native Linear AgentSession. " +
            "Use status to inspect ownership, start for normal issue implementation, and rename_branch for a " +
            "maintenance-only branch rename that must not enter plan approval.",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                action: {
                    type: "string",
                    enum: ["status", "start", "rename_branch"],
                    description: "Management action to perform.",
                },
                issueId: {
                    type: "string",
                    description: "Linear identifier (for example EXP-1826) or issue UUID.",
                },
                instruction: {
                    type: "string",
                    description: "Bounded instruction passed durably to the new LilCoder session.",
                },
                branch: {
                    type: "string",
                    description: "Requested branch suffix or full ticket-scoped branch for rename_branch.",
                },
            },
            required: ["action", "issueId"],
        },
        execute: async (_toolCallId, params) => {
            try {
                const config = managementConfig(pluginConfig);
                if (!config.enabled) {
                    return jsonResult({
                        error: "Coding-session management is disabled on this LilAgent profile.",
                    });
                }
                const conversational = pluginConfig?.conversational;
                const allowedAgentId = (typeof conversational?.agentId === "string" && conversational.agentId) ||
                    (typeof pluginConfig?.defaultAgentId === "string" && pluginConfig.defaultAgentId) ||
                    "main";
                if (ctx?.agentId && ctx.agentId !== allowedAgentId) {
                    return jsonResult({
                        error: `coding_sessions is reserved for LilAgent (${allowedAgentId}); ` +
                            `${ctx.agentId} cannot start delivery from an automatic specialist run.`,
                    });
                }
                if (!isValidIssueId(params.issueId)) {
                    return jsonResult({ error: `Invalid issueId: "${params.issueId}".` });
                }
                const linearApi = buildApi(pluginConfig);
                const issue = await linearApi.getIssueDetails(params.issueId);
                const identifier = issue.identifier ?? params.issueId;
                const statePath = pluginConfig?.dispatchStatePath;
                const handoffPath = config.handoffPath;
                const active = getActiveDispatch(await readDispatchState(statePath), identifier);
                const pending = getCodingSessionHandoff(issue.id, handoffPath);
                if (params.action === "status") {
                    return jsonResult({
                        identifier,
                        state: issue.state?.name ?? null,
                        delegate: issue.delegate?.name ?? null,
                        activeDispatch: active
                            ? {
                                status: active.status,
                                branch: active.branch,
                                sessionId: active.agentSessionId ?? null,
                            }
                            : null,
                        pendingHandoff: pending
                            ? {
                                operation: pending.operation,
                                instruction: pending.instruction,
                                targetBranch: pending.targetBranch ?? null,
                            }
                            : null,
                    });
                }
                const pausedBranchMaintenance = params.action === "rename_branch" && active?.status === "paused";
                if (active && !pausedBranchMaintenance) {
                    return jsonResult({
                        error: `A LilCoder dispatch is already ${active.status} for ${identifier}. ` +
                            "Do not create a competing AgentSession; steer or stop the existing coding session first.",
                        activeSessionId: active.agentSessionId ?? null,
                    });
                }
                const routing = delegateRoutingConfig(pluginConfig);
                const owner = config.owner?.trim() || "delivery";
                const targetDelegateId = routing.owners?.[owner];
                const selfDelegateId = routing.selfOwner
                    ? routing.owners?.[routing.selfOwner]
                    : undefined;
                if (!targetDelegateId) {
                    return jsonResult({
                        error: `No Linear app-user id is configured for coding owner "${owner}". ` +
                            "Set delegateRouting.owners and codingSessionManagement.owner.",
                    });
                }
                const currentDelegateId = issue.delegate?.id ?? null;
                if (currentDelegateId &&
                    currentDelegateId !== targetDelegateId &&
                    currentDelegateId !== selfDelegateId) {
                    return jsonResult({
                        error: `${identifier} is delegated to ${issue.delegate?.name ?? "another owner"}. ` +
                            "LilAgent will not override a human or unrelated agent delegation.",
                    });
                }
                let operation;
                let instruction = params.instruction?.trim() ?? "";
                let targetBranch;
                if (params.action === "rename_branch") {
                    operation = "rename_branch";
                    targetBranch = normalizeManagedBranch(identifier, params.branch ?? "");
                    instruction ||= `Rename the ticket branch to ${targetBranch}. Do not change source code.`;
                }
                else {
                    operation = "start";
                    if (!instruction) {
                        return jsonResult({ error: "instruction is required for action='start'" });
                    }
                }
                saveCodingSessionHandoff({
                    issueId: issue.id,
                    issueIdentifier: identifier,
                    operation,
                    instruction: instruction.slice(0, 4_000),
                    ...(targetBranch ? { targetBranch } : {}),
                }, handoffPath);
                try {
                    // Re-applying the same delegate does not create a new native session.
                    // Cycling is safe here because active dispatches and foreign delegates
                    // were rejected above, and the durable handoff is already persisted.
                    if (currentDelegateId === targetDelegateId) {
                        const released = await linearApi.updateIssue(issue.id, { delegateId: null });
                        if (!released)
                            throw new Error(`Linear did not release the idle ${identifier} delegate.`);
                    }
                    const delegated = await linearApi.updateIssue(issue.id, {
                        delegateId: targetDelegateId,
                    });
                    if (!delegated)
                        throw new Error(`Linear did not delegate ${identifier} to ${owner}.`);
                }
                catch (err) {
                    clearCodingSessionHandoff(issue.id, handoffPath);
                    throw err;
                }
                return jsonResult({
                    success: true,
                    identifier,
                    operation,
                    instruction,
                    targetBranch: targetBranch ?? null,
                    delegatedTo: owner,
                    message: `Delegated ${identifier} to LilCoder. Linear will create the coding AgentSession; ` +
                        "the instruction will be consumed there exactly once.",
                });
            }
            catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                api.logger.error(`coding_sessions tool error: ${message}`);
                return jsonResult({ error: message });
            }
        },
    };
}
