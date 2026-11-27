/**
 * review-request-service.ts — LilReviewer's consumer for pull-request-only
 * review requests (no Linear issue).
 *
 * Registered via api.registerService() on the profile with
 * `reviewRequests.consume: true`. Every poll it claims at most one pending
 * request from the shared mailbox, prepares a container for the PR under a
 * synthetic `PR-<repo>-<n>` key, and runs the Code Review plan's roles
 * (Warden, then Apex Reviewer) exactly as the ticketed path does. It never
 * calls the Linear API and never writes dispatch state.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { buildContainerSpec, checkoutPullRequestInContainer, startOrReuseContainer, } from "../infra/container-runner.js";
import { getContainerRecord, setContainerRecord } from "../infra/container-registry.js";
import { hydrateGitHubRepositoryCatalog } from "../infra/github-repository-catalog.js";
import { runStandaloneReview } from "./orchestrator.js";
import { parseGitHubPullRequestUrl, resolveReviewTargets } from "./review-context.js";
import { claimNextPullRequestReview, finishReviewRequest, reviewRequestMailboxPath, reviewRequestsConfig, } from "./review-request-mailbox.js";
import { resolveStatePlan } from "./state-plan.js";
const DEFAULT_POLL_MS = 10_000;
/** Linear client stand-in: the ticketless path must never reach Linear. */
export function createNoLinearApi(logger) {
    return new Proxy({}, {
        get(_target, property) {
            if (property === "then")
                return undefined;
            return async () => {
                logger.warn(`[review-requests] blocked Linear call ${String(property)} on a ticketless review`);
                return undefined;
            };
        },
    });
}
/** The plan LilReviewer runs for Code Review, including any config override. */
export function codeReviewPlan(pluginConfig) {
    const plan = resolveStatePlan({ name: "Code Review", type: "started" }, pluginConfig);
    if (!plan)
        throw new Error("No Code Review plan is configured.");
    return plan;
}
/** Synthetic workspace key for a pull-request-only review. */
export function pullRequestReviewKey(target) {
    return `PR-${target.repoName}-${target.number}`.replace(/[^a-zA-Z0-9_.-]/g, "-");
}
async function preparePullRequestContainer(api, pluginConfig, identifier, target) {
    const nowMs = Date.now();
    const branch = `review/${identifier}`;
    const start = await startOrReuseContainer(buildContainerSpec(identifier, [target.repoName], branch, pluginConfig, nowMs), api.logger, pluginConfig);
    const existing = getContainerRecord(identifier);
    setContainerRecord({
        issueIdentifier: identifier,
        containerName: start.name,
        repos: [target.repoName],
        branch,
        createdAtMs: start.reused && existing ? existing.createdAtMs : nowMs,
        lastUsedMs: nowMs,
    });
    const checkout = await checkoutPullRequestInContainer(start.name, target.repoName, target.url, target.number, pluginConfig);
    if (checkout.status !== 0) {
        throw new Error(`could not check out ${target.url}: ${checkout.stderr.trim().slice(0, 300)}`);
    }
    const containersBase = pluginConfig?.containersBaseDir ??
        pluginConfig?.worktreeBaseDir ??
        join(process.env.HOME ?? homedir(), ".openclaw", "containers");
    return { containerName: start.name, worktreePath: join(containersBase, identifier) };
}
/**
 * Run one claimed pull-request-only review end to end.
 * @returns the outcome; never throws
 */
export async function runPullRequestReview(api, request, deps = {}) {
    try {
        const pluginConfig = await hydrateGitHubRepositoryCatalog(api.pluginConfig);
        const parsed = request.prUrl ? parseGitHubPullRequestUrl(request.prUrl) : null;
        if (!parsed) {
            return { status: "error", verdicts: {}, summary: `Not a GitHub pull request URL: ${request.prUrl ?? "(missing)"}` };
        }
        const { targets, unmatched } = resolveReviewTargets([parsed], pluginConfig);
        if (!targets.length) {
            return {
                status: "error",
                verdicts: {},
                summary: `Repository ${unmatched[0]?.repository ?? parsed.repository} is not configured for LilReviewer.`,
            };
        }
        const target = targets[0];
        const identifier = pullRequestReviewKey(target);
        const prepared = await (deps.prepare ?? preparePullRequestContainer)(api, pluginConfig, identifier, target);
        const issue = {
            id: `review-request-${request.id}`,
            identifier,
            title: `Pull request ${target.repository}#${target.number} (no Linear ticket)`,
            description: request.instruction ?? null,
        };
        const dispatch = {
            issueId: issue.id,
            issueIdentifier: identifier,
            issueTitle: issue.title,
            worktreePath: prepared.worktreePath,
            branch: `review/${identifier}`,
            tier: "small",
            model: "review",
            status: "working",
            dispatchedAt: new Date().toISOString(),
            attempt: 0,
            containerName: prepared.containerName,
            containerRepos: [target.repoName],
            reviewPullRequests: [target],
            grillGuidance: request.instruction,
        };
        const ctx = {
            api,
            linearApi: createNoLinearApi(api.logger),
            notify: async () => { },
            pluginConfig,
        };
        return await (deps.review ?? runStandaloneReview)(ctx, dispatch, issue, codeReviewPlan(pluginConfig));
    }
    catch (err) {
        return {
            status: "error",
            verdicts: {},
            summary: `The review could not run: ${(err instanceof Error ? err.message : String(err)).slice(0, 600)}`,
        };
    }
}
/** Map an outcome onto the mailbox entry fields. */
export function outcomeToRequestResult(outcome) {
    const securityVerdict = outcome.verdicts.warden;
    const codeVerdicts = Object.entries(outcome.verdicts).filter(([roleId]) => roleId !== "warden");
    const reviewVerdict = codeVerdicts.length
        ? codeVerdicts[codeVerdicts.length - 1][1]
        : securityVerdict && securityVerdict !== "pass" ? "skipped after the security gate blocked" : undefined;
    return {
        status: outcome.status === "error" ? "failed" : "done",
        ...(securityVerdict ? { securityVerdict } : {}),
        ...(reviewVerdict ? { reviewVerdict } : {}),
        summary: outcome.summary,
    };
}
/** Claim and run at most one pending pull-request-only request. */
export async function processNextReviewRequest(api, deps = {}) {
    const pluginConfig = api.pluginConfig;
    const mailbox = reviewRequestMailboxPath(pluginConfig);
    const request = await claimNextPullRequestReview(mailbox);
    if (!request)
        return undefined;
    api.logger.info(`[review-requests] reviewing ${request.prUrl} (request ${request.id}, by ${request.requestedBy})`);
    const outcome = await runPullRequestReview(api, request, deps);
    api.logger.info(`[review-requests] ${request.prUrl} finished: ${outcome.status} — ${outcome.summary.replace(/\s+/g, " ").slice(0, 300)}`);
    return finishReviewRequest(request.id, outcomeToRequestResult(outcome), mailbox);
}
/** Background service; active only when `reviewRequests.consume` is true. */
export function createReviewRequestService(api, deps = {}) {
    let timer = null;
    let running = false;
    const pluginConfig = api.pluginConfig;
    const config = reviewRequestsConfig(pluginConfig);
    const pollMs = typeof config.pollMs === "number" && config.pollMs >= 1_000 ? config.pollMs : DEFAULT_POLL_MS;
    const tick = async (logger) => {
        if (running)
            return;
        running = true;
        try {
            await processNextReviewRequest(api, deps);
        }
        catch (err) {
            logger.error(`[review-requests] poll failed: ${err}`);
        }
        finally {
            running = false;
        }
    };
    return {
        id: "linear-review-requests",
        start: async (ctx) => {
            ctx.logger.info(`[review-requests] consuming ${reviewRequestMailboxPath(pluginConfig)} every ${pollMs}ms`);
            timer = setInterval(() => void tick(ctx.logger), pollMs);
            timer.unref?.();
            void tick(ctx.logger);
        },
        stop: async () => {
            if (timer)
                clearInterval(timer);
            timer = null;
        },
    };
}
