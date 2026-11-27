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
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import type { LinearAgentApi } from "../api/linear-api.js";
import {
  buildContainerSpec,
  checkoutPullRequestInContainer,
  startOrReuseContainer,
} from "../infra/container-runner.js";
import { getContainerRecord, setContainerRecord } from "../infra/container-registry.js";
import { hydrateGitHubRepositoryCatalog } from "../infra/github-repository-catalog.js";
import type { ActiveDispatch } from "./dispatch-state.js";
import type { HookContext } from "./hook-context.js";
import { runStandaloneReview, type OrchIssue, type StandaloneReviewOutcome } from "./orchestrator.js";
import { parseGitHubPullRequestUrl, resolveReviewTargets, type ReviewTarget } from "./review-context.js";
import {
  claimNextPullRequestReview,
  finishReviewRequest,
  reviewRequestMailboxPath,
  reviewRequestsConfig,
  type ReviewRequest,
} from "./review-request-mailbox.js";
import { resolveStatePlan, type StatePlan } from "./state-plan.js";

const DEFAULT_POLL_MS = 10_000;

type ServiceContext = {
  logger: { info(msg: string): void; warn(msg: string): void; error(msg: string): void };
};

/** Linear client stand-in: the ticketless path must never reach Linear. */
export function createNoLinearApi(logger: { warn(msg: string): void }): LinearAgentApi {
  return new Proxy({}, {
    get(_target, property) {
      if (property === "then") return undefined;
      return async () => {
        logger.warn(`[review-requests] blocked Linear call ${String(property)} on a ticketless review`);
        return undefined;
      };
    },
  }) as unknown as LinearAgentApi;
}

/** The plan LilReviewer runs for Code Review, including any config override. */
export function codeReviewPlan(pluginConfig?: Record<string, unknown>): StatePlan {
  const plan = resolveStatePlan({ name: "Code Review", type: "started" }, pluginConfig);
  if (!plan) throw new Error("No Code Review plan is configured.");
  return plan;
}

/** Synthetic workspace key for a pull-request-only review. */
export function pullRequestReviewKey(target: Pick<ReviewTarget, "repoName" | "number">): string {
  return `PR-${target.repoName}-${target.number}`.replace(/[^a-zA-Z0-9_.-]/g, "-");
}

export interface ReviewRequestDeps {
  prepare?: (
    api: OpenClawPluginApi,
    pluginConfig: Record<string, unknown> | undefined,
    identifier: string,
    target: ReviewTarget,
  ) => Promise<{ containerName: string; worktreePath: string }>;
  review?: typeof runStandaloneReview;
}

async function preparePullRequestContainer(
  api: OpenClawPluginApi,
  pluginConfig: Record<string, unknown> | undefined,
  identifier: string,
  target: ReviewTarget,
): Promise<{ containerName: string; worktreePath: string }> {
  const nowMs = Date.now();
  const branch = `review/${identifier}`;
  const start = await startOrReuseContainer(
    buildContainerSpec(identifier, [target.repoName], branch, pluginConfig, nowMs),
    api.logger,
    pluginConfig,
  );
  const existing = getContainerRecord(identifier);
  setContainerRecord({
    issueIdentifier: identifier,
    containerName: start.name,
    repos: [target.repoName],
    branch,
    createdAtMs: start.reused && existing ? existing.createdAtMs : nowMs,
    lastUsedMs: nowMs,
  });
  const checkout = await checkoutPullRequestInContainer(
    start.name,
    target.repoName,
    target.url,
    target.number,
    pluginConfig,
  );
  if (checkout.status !== 0) {
    throw new Error(`could not check out ${target.url}: ${checkout.stderr.trim().slice(0, 300)}`);
  }
  const containersBase =
    (pluginConfig?.containersBaseDir as string) ??
    (pluginConfig?.worktreeBaseDir as string | undefined) ??
    join(process.env.HOME ?? homedir(), ".openclaw", "containers");
  return { containerName: start.name, worktreePath: join(containersBase, identifier) };
}

/**
 * Run one claimed pull-request-only review end to end.
 * @returns the outcome; never throws
 */
export async function runPullRequestReview(
  api: OpenClawPluginApi,
  request: ReviewRequest,
  deps: ReviewRequestDeps = {},
): Promise<StandaloneReviewOutcome> {
  try {
    const pluginConfig = await hydrateGitHubRepositoryCatalog(
      (api as any).pluginConfig as Record<string, unknown> | undefined,
    );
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
    const issue: OrchIssue = {
      id: `review-request-${request.id}`,
      identifier,
      title: `Pull request ${target.repository}#${target.number} (no Linear ticket)`,
      description: request.instruction ?? null,
    };
    const dispatch: ActiveDispatch = {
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
    } as ActiveDispatch;
    const ctx: HookContext = {
      api,
      linearApi: createNoLinearApi(api.logger),
      notify: async () => {},
      pluginConfig,
    };
    return await (deps.review ?? runStandaloneReview)(ctx, dispatch, issue, codeReviewPlan(pluginConfig));
  } catch (err) {
    return {
      status: "error",
      verdicts: {},
      summary: `The review could not run: ${(err instanceof Error ? err.message : String(err)).slice(0, 600)}`,
    };
  }
}

/** Map an outcome onto the mailbox entry fields. */
export function outcomeToRequestResult(outcome: StandaloneReviewOutcome): {
  status: "done" | "failed";
  securityVerdict?: string;
  reviewVerdict?: string;
  summary: string;
} {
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
export async function processNextReviewRequest(
  api: OpenClawPluginApi,
  deps: ReviewRequestDeps = {},
): Promise<ReviewRequest | undefined> {
  const pluginConfig = (api as any).pluginConfig as Record<string, unknown> | undefined;
  const mailbox = reviewRequestMailboxPath(pluginConfig);
  const request = await claimNextPullRequestReview(mailbox);
  if (!request) return undefined;
  api.logger.info(`[review-requests] reviewing ${request.prUrl} (request ${request.id}, by ${request.requestedBy})`);
  const outcome = await runPullRequestReview(api, request, deps);
  api.logger.info(`[review-requests] ${request.prUrl} finished: ${outcome.status} — ${outcome.summary.replace(/\s+/g, " ").slice(0, 300)}`);
  return finishReviewRequest(request.id, outcomeToRequestResult(outcome), mailbox);
}

/** Background service; active only when `reviewRequests.consume` is true. */
export function createReviewRequestService(api: OpenClawPluginApi, deps: ReviewRequestDeps = {}) {
  let timer: ReturnType<typeof setInterval> | null = null;
  let running = false;
  const pluginConfig = (api as any).pluginConfig as Record<string, unknown> | undefined;
  const config = reviewRequestsConfig(pluginConfig);
  const pollMs = typeof config.pollMs === "number" && config.pollMs >= 1_000 ? config.pollMs : DEFAULT_POLL_MS;

  const tick = async (logger: ServiceContext["logger"]) => {
    if (running) return;
    running = true;
    try {
      await processNextReviewRequest(api, deps);
    } catch (err) {
      logger.error(`[review-requests] poll failed: ${err}`);
    } finally {
      running = false;
    }
  };

  return {
    id: "linear-review-requests",
    start: async (ctx: ServiceContext) => {
      ctx.logger.info(`[review-requests] consuming ${reviewRequestMailboxPath(pluginConfig)} every ${pollMs}ms`);
      timer = setInterval(() => void tick(ctx.logger), pollMs);
      timer.unref?.();
      void tick(ctx.logger);
    },
    stop: async () => {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
