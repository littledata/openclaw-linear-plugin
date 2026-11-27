import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { enqueuePullRequestReview, findReviewRequest } from "./review-request-mailbox.js";
import {
  codeReviewPlan,
  createNoLinearApi,
  outcomeToRequestResult,
  processNextReviewRequest,
  pullRequestReviewKey,
  runPullRequestReview,
} from "./review-request-service.js";

const PR = "https://github.com/littledata/ld-shopify/pull/1942";

function makeApi(extra: Record<string, unknown> = {}) {
  const mailboxPath = join(mkdtempSync(join(tmpdir(), "review-service-")), "requests.json");
  const api = {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    pluginConfig: {
      reviewRequests: { consume: true, mailboxPath },
      repos: { "ld-shopify": { path: "/repos/ld-shopify", github: "littledata/ld-shopify" } },
      ...extra,
    },
  } as any;
  return { api, mailboxPath };
}

describe("pull-request-only review consumer", () => {
  it("runs Warden then Apex Reviewer against a PR container with a synthetic key", async () => {
    const { api, mailboxPath } = makeApi();
    const queued = await enqueuePullRequestReview(
      { prUrl: PR, requestedBy: "lilagent", instruction: "check the migration" },
      mailboxPath,
    );
    const prepare = vi.fn().mockResolvedValue({ containerName: "openclaw-linear-pr", worktreePath: "/tmp/pr" });
    const review = vi.fn().mockResolvedValue({
      status: "pass",
      verdicts: { warden: "pass", "apex-reviewer": "pass" },
      summary: "Warden: pass\nApex Reviewer: pass",
    });

    const finished = await processNextReviewRequest(api, { prepare, review });

    expect(prepare).toHaveBeenCalledWith(api, expect.anything(), "PR-ld-shopify-1942", expect.objectContaining({
      repoName: "ld-shopify",
      number: 1942,
    }));
    const [ctx, dispatch, issue, plan] = review.mock.calls[0];
    expect(plan.phases.map((phase: any) => phase.agentId)).toEqual(["warden", "apex-reviewer"]);
    expect(dispatch).toMatchObject({
      issueIdentifier: "PR-ld-shopify-1942",
      containerName: "openclaw-linear-pr",
      containerRepos: ["ld-shopify"],
      grillGuidance: "check the migration",
    });
    expect(dispatch.agentSessionId).toBeUndefined();
    expect(issue.identifier).toBe("PR-ld-shopify-1942");
    expect(ctx.linearApi).toBeDefined();
    expect(finished).toMatchObject({ id: queued.id, status: "done", securityVerdict: "pass", reviewVerdict: "pass" });
    expect(findReviewRequest({ requestId: queued.id }, mailboxPath)?.status).toBe("done");
  });

  it("records a Warden block with the code review skipped", () => {
    expect(outcomeToRequestResult({
      status: "fail",
      verdicts: { warden: "fail — SQL injection in admin search" },
      summary: "Warden: fail",
    })).toEqual({
      status: "done",
      securityVerdict: "fail — SQL injection in admin search",
      reviewVerdict: "skipped after the security gate blocked",
      summary: "Warden: fail",
    });
  });

  it("marks an infrastructure failure as failed without a verdict", async () => {
    const { api, mailboxPath } = makeApi();
    const queued = await enqueuePullRequestReview({ prUrl: PR, requestedBy: "lilagent" }, mailboxPath);
    const prepare = vi.fn().mockRejectedValue(new Error("docker is down"));
    const review = vi.fn();

    const finished = await processNextReviewRequest(api, { prepare, review });

    expect(review).not.toHaveBeenCalled();
    expect(finished).toMatchObject({ id: queued.id, status: "failed" });
    expect(finished?.summary).toMatch(/docker is down/);
    expect(finished?.reviewVerdict).toBeUndefined();
  });

  it("fails a PR whose repository is not configured", async () => {
    const { api } = makeApi({ repos: {} });
    const outcome = await runPullRequestReview(api, {
      id: "r1",
      prUrl: "https://github.com/someone/else/pull/1",
      requestedBy: "lilagent",
      requestedAt: new Date().toISOString(),
      status: "running",
    }, { prepare: vi.fn(), review: vi.fn() });
    expect(outcome).toMatchObject({ status: "error" });
    expect(outcome.summary).toMatch(/not configured/);
  });

  it("does nothing when no request is pending", async () => {
    const { api } = makeApi();
    const review = vi.fn();
    expect(await processNextReviewRequest(api, { prepare: vi.fn(), review })).toBeUndefined();
    expect(review).not.toHaveBeenCalled();
  });

  it("blocks every Linear call on the ticketless path", async () => {
    const logger = { warn: vi.fn() };
    const linear = createNoLinearApi(logger) as any;
    await expect(linear.emitActivity("s", { type: "thought", body: "x" })).resolves.toBeUndefined();
    await expect(linear.updateIssue("i", { delegateId: null })).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it("uses the configured Code Review plan and a safe container key", () => {
    expect(codeReviewPlan().phases.map((phase) => phase.agentId)).toEqual(["warden", "apex-reviewer"]);
    expect(pullRequestReviewKey({ repoName: "ld shopify/x", number: 3 })).toBe("PR-ld-shopify-x-3");
  });
});
