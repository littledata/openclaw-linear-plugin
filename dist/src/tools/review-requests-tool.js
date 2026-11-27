import { jsonResult } from "openclaw/plugin-sdk/core";
import { LinearAgentApi, resolveLinearToken } from "../api/linear-api.js";
import { isValidIssueId } from "../infra/validation.js";
import { delegateRoutingConfig } from "../pipeline/delegate-routing.js";
import { conversationalRole } from "../pipeline/mode-config.js";
import { parseGitHubPullRequestUrl } from "../pipeline/review-context.js";
import { ReviewRequestConflictError, deleteReviewRequest, enqueuePullRequestReview, findActiveIssueReviewRequest, findReviewRequest, reviewRequestMailboxPath, reviewRequestsConfig, saveIssueReviewRequest, } from "../pipeline/review-request-mailbox.js";
const STRICT_PR_URL = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+\/?$/;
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
function publicView(request) {
    return {
        requestId: request.id,
        status: request.status,
        prUrl: request.prUrl ?? null,
        issue: request.issueIdentifier ?? null,
        requestedAt: request.requestedAt,
        finishedAt: request.finishedAt ?? null,
        securityVerdict: request.securityVerdict ?? null,
        reviewVerdict: request.reviewVerdict ?? null,
        summary: request.summary ?? null,
    };
}
/** Create the `review_requests` tool. */
export function createReviewRequestsTool(api, ctx, deps = {}) {
    const pluginConfig = api.pluginConfig;
    return {
        name: "review_requests",
        label: "Review Requests",
        description: "Ask LilReviewer to review a GitHub pull request or a Linear issue's linked PRs. LilReviewer runs a " +
            "Warden security gate and then an Apex code review, and publishes its verdict on the GitHub PR. " +
            "This hands the review to LilReviewer; it is not you reviewing code. Use start with a PR URL (no ticket " +
            "needed) or a Linear issue id, and status to check a request.",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                action: { type: "string", enum: ["start", "status"], description: "start a review, or read a request's status." },
                prUrl: { type: "string", description: "GitHub pull request URL, e.g. https://github.com/org/repo/pull/123." },
                issueId: { type: "string", description: "Linear identifier (e.g. CORE-2023) or issue UUID." },
                instruction: { type: "string", description: "Optional focus or context for the reviewer." },
                requestId: { type: "string", description: "Request id returned by start (status only)." },
            },
            required: ["action"],
        },
        execute: async (_toolCallId, params) => {
            try {
                const config = reviewRequestsConfig(pluginConfig);
                if (!config.enabled) {
                    return jsonResult({ error: "Review requests are disabled on this profile." });
                }
                const conversational = pluginConfig?.conversational;
                const allowedAgentId = (typeof conversational?.agentId === "string" && conversational.agentId) ||
                    (typeof pluginConfig?.defaultAgentId === "string" && pluginConfig.defaultAgentId) ||
                    "main";
                if (ctx?.agentId && ctx.agentId !== allowedAgentId) {
                    return jsonResult({
                        error: `review_requests is reserved for the conversational agent (${allowedAgentId}); ${ctx.agentId} cannot use it.`,
                    });
                }
                const mailbox = reviewRequestMailboxPath(pluginConfig);
                const prUrl = params.prUrl?.trim() || undefined;
                const issueRef = params.issueId?.trim() || undefined;
                if (prUrl && !STRICT_PR_URL.test(prUrl)) {
                    return jsonResult({ error: `Not a GitHub pull request URL: "${prUrl}". Expected https://github.com/<owner>/<repo>/pull/<number>.` });
                }
                if (issueRef && !isValidIssueId(issueRef)) {
                    return jsonResult({ error: `Invalid issueId: "${issueRef}".` });
                }
                if (params.action === "status") {
                    let issueId;
                    if (issueRef && !params.requestId) {
                        const issue = await (deps.linearApi ?? (() => buildApi(pluginConfig)))().getIssueDetails(issueRef);
                        issueId = issue.id;
                    }
                    const request = findReviewRequest({ requestId: params.requestId, prUrl, issueId }, mailbox);
                    return jsonResult(request ? publicView(request) : { error: "No matching review request was found." });
                }
                if (params.action !== "start") {
                    return jsonResult({ error: `Unknown action "${String(params.action)}".` });
                }
                if (!prUrl && !issueRef) {
                    return jsonResult({ error: "start needs a prUrl, an issueId, or both." });
                }
                const role = conversationalRole(pluginConfig);
                const requestedBy = role === "development" ? "lilcoder" : "lilagent";
                const requestedVia = typeof ctx?.messageChannel === "string" ? ctx.messageChannel : undefined;
                const instruction = params.instruction?.trim() || undefined;
                const parsed = prUrl ? parseGitHubPullRequestUrl(prUrl) : null;
                if (!issueRef) {
                    try {
                        const request = await enqueuePullRequestReview({
                            prUrl: prUrl,
                            repo: parsed?.repository,
                            prNumber: parsed?.number,
                            instruction,
                            requestedBy,
                            requestedVia,
                        }, mailbox);
                        return jsonResult({
                            success: true,
                            requestId: request.id,
                            status: request.status,
                            message: `Queued a LilReviewer review of ${prUrl}. Warden runs a security gate, then Apex reviews the code; ` +
                                "the verdict will appear on the pull request. Use status with this request id to check progress.",
                        });
                    }
                    catch (err) {
                        if (err instanceof ReviewRequestConflictError) {
                            return jsonResult({ error: err.message, existing: publicView(err.existing) });
                        }
                        throw err;
                    }
                }
                const linearApi = (deps.linearApi ?? (() => buildApi(pluginConfig)))();
                const issue = await linearApi.getIssueDetails(issueRef);
                const identifier = issue.identifier ?? issueRef;
                const routing = delegateRoutingConfig(pluginConfig);
                const reviewDelegateId = routing.owners?.review;
                if (!reviewDelegateId) {
                    return jsonResult({ error: "No Linear app-user id is configured for the review owner (delegateRouting.owners.review)." });
                }
                const selfDelegateId = routing.selfOwner ? routing.owners?.[routing.selfOwner] : undefined;
                const currentDelegateId = issue.delegate?.id ?? null;
                if (currentDelegateId && currentDelegateId !== reviewDelegateId && currentDelegateId !== selfDelegateId) {
                    return jsonResult({
                        error: `${identifier} is delegated to ${issue.delegate?.name ?? "another owner"}. ` +
                            "I will not override a human or another agent's delegation; clear it first.",
                    });
                }
                const active = findActiveIssueReviewRequest(issue.id, mailbox);
                if (active?.status === "running") {
                    return jsonResult({ error: `LilReviewer is already reviewing ${identifier} (request ${active.id}).`, existing: publicView(active) });
                }
                let request;
                try {
                    request = await saveIssueReviewRequest({
                        issueId: issue.id,
                        issueIdentifier: identifier,
                        prUrl,
                        repo: parsed?.repository,
                        prNumber: parsed?.number,
                        instruction,
                        requestedBy,
                        requestedVia,
                    }, mailbox);
                }
                catch (err) {
                    if (err instanceof ReviewRequestConflictError) {
                        return jsonResult({ error: err.message, existing: publicView(err.existing) });
                    }
                    throw err;
                }
                try {
                    // Re-applying the same delegate does not create a new AgentSession,
                    // so cycle it, exactly like coding_sessions does.
                    if (currentDelegateId === reviewDelegateId) {
                        const released = await linearApi.updateIssue(issue.id, { delegateId: null });
                        if (!released)
                            throw new Error(`Linear did not release the idle ${identifier} delegate.`);
                    }
                    const delegated = await linearApi.updateIssue(issue.id, { delegateId: reviewDelegateId });
                    if (!delegated)
                        throw new Error(`Linear did not delegate ${identifier} to LilReviewer.`);
                }
                catch (err) {
                    await deleteReviewRequest(request.id, mailbox).catch(() => { });
                    throw err;
                }
                return jsonResult({
                    success: true,
                    requestId: request.id,
                    identifier,
                    message: `Delegated ${identifier} to LilReviewer. It runs the Warden security gate, then the Apex code review, ` +
                        `in a Linear session on ${identifier}, and publishes its verdict on the linked pull request` +
                        `${prUrl ? ` (${prUrl})` : "s"}.`,
                });
            }
            catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                api.logger.error(`review_requests tool error: ${message}`);
                return jsonResult({ error: message });
            }
        },
    };
}
