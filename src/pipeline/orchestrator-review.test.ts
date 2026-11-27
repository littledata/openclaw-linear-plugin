import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { runAgentMock, execCodexMock, checkoutPullRequestMock, publishPullRequestReviewMock, resolveReviewerThreadsMock, inspectPullRequestReadinessMock, updateDispatchProgressMock, completeDispatchMock } = vi.hoisted(() => ({
  runAgentMock: vi.fn(),
  execCodexMock: vi.fn(),
  checkoutPullRequestMock: vi.fn(),
  publishPullRequestReviewMock: vi.fn(),
  resolveReviewerThreadsMock: vi.fn(),
  inspectPullRequestReadinessMock: vi.fn(),
  updateDispatchProgressMock: vi.fn(),
  completeDispatchMock: vi.fn(),
}));

vi.mock("../infra/github-pr-readiness.js", () => ({
  inspectPullRequestMergeReadiness: inspectPullRequestReadinessMock,
}));

vi.mock("../agent/agent.js", () => ({
  READ_ONLY_DENY: [],
  HOST_CODE_RUNNER_DENY: [],
  runAgent: runAgentMock,
}));

vi.mock("../infra/container-runner.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../infra/container-runner.js")>();
  return {
    ...actual,
    execCodexInContainer: execCodexMock,
    checkoutPullRequestInContainer: checkoutPullRequestMock,
    publishPullRequestReviewInContainer: publishPullRequestReviewMock,
    resolveReviewerThreadsInContainer: resolveReviewerThreadsMock,
  };
});

vi.mock("./dispatch-state.js", () => ({
  updateDispatchProgress: updateDispatchProgressMock,
  completeDispatch: completeDispatchMock,
}));

import { runStandaloneReview, runStatePlan } from "./orchestrator.js";
import { clearPlanApproval, getPlanApproval } from "./plan-approval-state.js";
import { resolveStatePlan } from "./state-plan.js";

describe("review verdict recovery", () => {
  beforeEach(() => {
    clearPlanApproval("issue-1");
    runAgentMock.mockReset();
    execCodexMock.mockReset();
    checkoutPullRequestMock.mockReset().mockResolvedValue({ status: 0, stdout: "", stderr: "" });
    publishPullRequestReviewMock.mockReset().mockResolvedValue({ status: 0, stdout: "", stderr: "" });
    resolveReviewerThreadsMock.mockReset().mockResolvedValue({
      status: 0,
      stdout: JSON.stringify({ reviewer: "lilreviewer", resolved: 0 }),
      stderr: "",
    });
    inspectPullRequestReadinessMock.mockReset().mockResolvedValue({
      snapshot: {
        url: "https://github.com/littledata/transaction-monitor-2/pull/1700",
        state: "OPEN",
        isDraft: false,
        mergeable: "MERGEABLE",
        mergeStateStatus: "BLOCKED",
        reviewDecision: "REVIEW_REQUIRED",
        checks: [],
        unresolvedReviewerThreads: 0,
        unresolvedExternalThreads: 0,
        externalChangesRequestedBy: [],
      },
      blockers: [],
      pendingChecks: [],
      context: "PR merge readiness: no non-approval blockers",
    });
    updateDispatchProgressMock.mockReset().mockResolvedValue(undefined);
    completeDispatchMock.mockReset().mockResolvedValue(undefined);
  });

  it("asks the reviewer for a format-only correction when a successful review omits its verdict line", async () => {
    execCodexMock
      .mockResolvedValueOnce({
        success: true,
        output: "I inspected the linked PR and found no security concerns.",
      })
      .mockResolvedValueOnce({
        success: true,
        output: "SECURITY: pass",
      });

    const emitActivity = vi.fn().mockResolvedValue(undefined);
    const createComment = vi.fn().mockResolvedValue("comment-1");
    const updateIssue = vi.fn().mockResolvedValue(true);
    const ctx = {
      api: {
        logger: {
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
          debug: vi.fn(),
        },
      },
      linearApi: {
        getIssueDetails: vi.fn().mockResolvedValue({
          title: "Review exact PR",
          description: "Check the attached change.",
          delegate: { id: "lil-reviewer-id" },
          team: { id: "team-1" },
        }),
        getViewerId: vi.fn().mockResolvedValue("lil-reviewer-id"),
        emitActivity,
        createComment,
        updateIssue,
      },
      notify: vi.fn().mockResolvedValue(undefined),
      pluginConfig: {},
    } as any;
    const dispatch = {
      issueId: "issue-1",
      issueIdentifier: "CORE-1740",
      issueTitle: "Review exact PR",
      worktreePath: "/tmp/openclaw-linear-review-test",
      branch: "CORE-1740/review",
      tier: "medium",
      model: "test-model",
      status: "dispatched",
      dispatchedAt: "2026-07-13T10:00:00.000Z",
      attempt: 0,
      agentSessionId: "session-1",
      containerName: "openclaw-linear-CORE-1740",
      containerRepos: ["ld-shopify"],
      reviewPullRequests: [{
        url: "https://github.com/littledata/ld-shopify/pull/1740",
        repoName: "ld-shopify",
        repository: "littledata/ld-shopify",
        number: 1740,
      }],
    } as any;

    await runStatePlan(ctx, dispatch, {
      stateLabel: "code-review",
      phases: [{ type: "review", role: "warden", gate: true }],
      onSuccess: null,
    });

    expect(execCodexMock).toHaveBeenCalledTimes(2);
    expect(runAgentMock).not.toHaveBeenCalled();
    expect(checkoutPullRequestMock).toHaveBeenCalledTimes(1);
    expect(checkoutPullRequestMock).toHaveBeenCalledWith(
      "openclaw-linear-CORE-1740",
      "ld-shopify",
      "https://github.com/littledata/ld-shopify/pull/1740",
      1740,
      {},
    );
    expect(execCodexMock.mock.calls[1][0].prompt).toContain("Your review completed, but its verdict format was missing");
    expect(execCodexMock.mock.calls[0][0]).toMatchObject({
      containerName: "openclaw-linear-CORE-1740",
      workdir: "/work/ld-shopify",
      githubRole: undefined,
    });
    expect(execCodexMock.mock.calls[0][0].prompt).toContain("authoritative");
    expect(publishPullRequestReviewMock).toHaveBeenCalledWith(
      "openclaw-linear-CORE-1740",
      "ld-shopify",
      "https://github.com/littledata/ld-shopify/pull/1740",
      expect.stringContaining("### Warden"),
      true,
      {},
    );
    expect(publishPullRequestReviewMock.mock.calls[0][3]).toContain("### Warden");
    expect(createComment).not.toHaveBeenCalled();
    expect(updateIssue).toHaveBeenCalledWith("issue-1", { delegateId: null });
    expect(completeDispatchMock).toHaveBeenCalledWith(
      "CORE-1740",
      expect.objectContaining({ status: "done" }),
      undefined,
    );
    expect(emitActivity).toHaveBeenCalledWith(
      "session-1",
      expect.objectContaining({ type: "response", body: expect.stringContaining("all phases passed") }),
    );
  });

  it("runs the full Warden + Apex bundle and publishes one overall failure", async () => {
    execCodexMock
      .mockResolvedValueOnce({
        success: true,
        output: "The query accepts untrusted input.\nSECURITY: fail — parameterize the query",
      })
      .mockResolvedValueOnce({ success: true, output: "REVIEW: pass" });
    const createComment = vi.fn().mockResolvedValue("comment-1");
    const emitActivity = vi.fn().mockResolvedValue(undefined);
    let currentDelegateId = "lil-reviewer-id";
    const updateIssue = vi.fn().mockImplementation(async (_issueId, input) => {
      if (typeof input.delegateId === "string") {
        currentDelegateId = input.delegateId;
      }
      return true;
    });
    const ctx = {
      api: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
      linearApi: {
        getIssueDetails: vi.fn().mockImplementation(async () => ({
          title: "Review",
          delegate: { id: currentDelegateId },
          team: { id: "team-1" },
        })),
        emitActivity,
        createComment,
        getTeamStates: vi.fn().mockResolvedValue([
          { id: "state-progress", name: "In Progress", type: "started" },
        ]),
        updateIssue,
      },
      notify: vi.fn().mockResolvedValue(undefined),
      pluginConfig: {
        delegateRouting: {
          enabled: true,
          selfOwner: "review",
          owners: {
            delivery: "lil-coder-id",
            review: "lil-reviewer-id",
          },
          stateOwners: {
            "In Progress": "delivery",
            "In Code Review": "review",
          },
        },
      },
    } as any;
    const dispatch = {
      issueId: "issue-1",
      issueIdentifier: "CORE-1731",
      issueTitle: "Review",
      worktreePath: "/tmp/openclaw-linear-review-test",
      branch: "CORE-1731/review",
      tier: "medium",
      model: "test-model",
      status: "dispatched",
      dispatchedAt: "2026-07-13T10:00:00.000Z",
      attempt: 0,
      agentSessionId: "session-1",
      containerName: "openclaw-linear-CORE-1731",
      containerRepos: ["transaction-monitor-2"],
      reviewPullRequests: [{
        url: "https://github.com/littledata/transaction-monitor-2/pull/1541",
        repoName: "transaction-monitor-2",
        repository: "littledata/transaction-monitor-2",
        number: 1541,
      }],
    } as any;

    await runStatePlan(ctx, dispatch, {
      stateLabel: "code-review",
      phases: [
        { type: "review", role: "warden", gate: true },
        { type: "review", role: "apex", gate: true },
      ],
      onSuccess: null,
      onFailure: { names: ["In Progress"] },
    });

    expect(execCodexMock).toHaveBeenCalledTimes(2);
    expect(runAgentMock).not.toHaveBeenCalled();
    expect(publishPullRequestReviewMock).toHaveBeenCalledTimes(1);
    expect(publishPullRequestReviewMock).toHaveBeenCalledWith(
      "openclaw-linear-CORE-1731",
      "transaction-monitor-2",
      "https://github.com/littledata/transaction-monitor-2/pull/1541",
      expect.stringContaining("### Apex"),
      false,
      expect.objectContaining({
        delegateRouting: expect.objectContaining({
          selfOwner: "review",
        }),
      }),
    );
    expect(publishPullRequestReviewMock.mock.calls[0][3]).toContain("### Warden");
    expect(updateIssue).toHaveBeenCalledOnce();
    expect(updateIssue).toHaveBeenCalledWith("issue-1", {
      stateId: "state-progress",
      delegateId: "lil-coder-id",
    });
    expect(completeDispatchMock).toHaveBeenCalledWith(
      "CORE-1731",
      expect.objectContaining({ status: "failed" }),
      undefined,
    );
    expect(createComment).not.toHaveBeenCalled();
    expect(emitActivity).toHaveBeenCalledWith(
      "session-1",
      expect.objectContaining({ type: "response", body: expect.stringContaining("parameterize the query") }),
    );
    const rejection = emitActivity.mock.calls
      .map((call) => call[1])
      .find((activity) => activity?.type === "response")?.body;
    expect(rejection).toContain(
      "## Warden rejected [PR #1541](https://github.com/littledata/transaction-monitor-2/pull/1541)",
    );
    expect(rejection).toContain("### Findings");
    expect(rejection).not.toContain("Blocked at");
    expect(rejection).not.toContain("review:warden");
    expect(getPlanApproval("issue-1")).toEqual(expect.objectContaining({
      status: "approved",
      kind: "review-remediation",
      reviewFindings: expect.stringContaining("parameterize the query"),
    }));
    clearPlanApproval("issue-1");
  });

  function routedReviewContext() {
    const emitActivity = vi.fn().mockResolvedValue(undefined);
    const updateIssue = vi.fn().mockResolvedValue(true);
    const ctx = {
      api: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
      linearApi: {
        getIssueDetails: vi.fn().mockResolvedValue({
          title: "Review",
          delegate: { id: "lil-reviewer-id" },
          team: { id: "team-1" },
        }),
        getViewerId: vi.fn().mockResolvedValue("lil-reviewer-id"),
        emitActivity,
        createComment: vi.fn().mockResolvedValue("comment-1"),
        getTeamStates: vi.fn().mockResolvedValue([
          { id: "state-progress", name: "In Progress", type: "started" },
          { id: "state-review", name: "Code Review", type: "started" },
        ]),
        updateIssue,
      },
      notify: vi.fn().mockResolvedValue(undefined),
      pluginConfig: {
        delegateRouting: {
          enabled: true,
          selfOwner: "review",
          owners: { delivery: "lil-coder-id", review: "lil-reviewer-id" },
          stateOwners: { "In Progress": "delivery", "Code Review": "review" },
        },
      },
    } as any;
    const dispatch = {
      issueId: "issue-1",
      issueIdentifier: "CORE-2023",
      issueTitle: "Review",
      worktreePath: "/tmp/openclaw-linear-review-test",
      branch: "CORE-2023/review",
      tier: "medium",
      model: "test-model",
      status: "dispatched",
      dispatchedAt: "2026-11-26T10:00:00.000Z",
      attempt: 0,
      agentSessionId: "session-1",
      containerName: "openclaw-linear-CORE-2023",
      containerRepos: ["ld-shopify"],
      reviewPullRequests: [{
        url: "https://github.com/littledata/ld-shopify/pull/1942",
        repoName: "ld-shopify",
        repository: "littledata/ld-shopify",
        number: 1942,
      }],
    } as any;
    return { ctx, dispatch, emitActivity, updateIssue };
  }

  it("leaves a rejected review in Code Review without handing it to the coding agent", async () => {
    execCodexMock
      .mockResolvedValueOnce({ success: true, output: "SECURITY: pass" })
      .mockResolvedValueOnce({
        success: true,
        output: "The guard is missing.\nREVIEW: fail — add the admin guard",
      });
    const { ctx, dispatch, emitActivity, updateIssue } = routedReviewContext();

    await runStatePlan(ctx, dispatch, resolveStatePlan({ name: "Code Review", type: "started" })!);

    expect(publishPullRequestReviewMock).toHaveBeenCalledTimes(1);
    expect(updateIssue).not.toHaveBeenCalledWith("issue-1", expect.objectContaining({ stateId: expect.anything() }));
    expect(updateIssue).not.toHaveBeenCalledWith("issue-1", expect.objectContaining({ delegateId: "lil-coder-id" }));
    const rejection = emitActivity.mock.calls
      .map((call) => call[1])
      .find((activity) => activity?.type === "response")?.body;
    expect(rejection).toContain("add the admin guard");
    expect(rejection).not.toContain("returned to");
    clearPlanApproval("issue-1");
  });

  it("never runs the approving reviewer after Warden blocks, and keeps Warden silent on a pass", async () => {
    execCodexMock.mockResolvedValueOnce({
      success: true,
      output: "An unauthenticated caller can read any tenant's orders via the new route.\nSECURITY: fail — cross-tenant read on /orders",
    });
    const { ctx, dispatch, updateIssue } = routedReviewContext();

    await runStatePlan(ctx, dispatch, resolveStatePlan({ name: "Code Review", type: "started" })!);

    expect(execCodexMock).toHaveBeenCalledTimes(1);
    const wardenPrompt = execCodexMock.mock.calls[0][0].prompt as string;
    expect(wardenPrompt).toContain("Security-gate this change");
    expect(wardenPrompt).toContain("If nothing meets the blocking bar, post nothing at all to the PR");
    expect(wardenPrompt).not.toContain("Post your findings as a review COMMENT");
    expect(updateIssue).not.toHaveBeenCalledWith("issue-1", expect.objectContaining({ stateId: expect.anything() }));
    clearPlanApproval("issue-1");
  });

  it("reports a review that could not run without publishing a verdict or moving the ticket", async () => {
    execCodexMock.mockResolvedValueOnce({
      success: false,
      output: "Read-only agent run failed (embedded runner unavailable).",
    });
    const { ctx, dispatch, emitActivity, updateIssue } = routedReviewContext();

    await runStatePlan(ctx, dispatch, resolveStatePlan({ name: "Code Review", type: "started" })!);

    expect(publishPullRequestReviewMock).not.toHaveBeenCalled();
    expect(updateIssue).not.toHaveBeenCalled();
    expect(getPlanApproval("issue-1")).toBeUndefined();
    const activities = emitActivity.mock.calls.map((call) => call[1]);
    expect(activities.some((activity) => activity?.type === "response" && /rejected/.test(activity.body))).toBe(false);
    expect(activities).toContainEqual(expect.objectContaining({
      type: "error",
      body: expect.stringContaining("Review could not run"),
    }));
    expect(completeDispatchMock).toHaveBeenCalledWith(
      "CORE-2023",
      expect.objectContaining({ status: "failed" }),
      undefined,
    );
  });

  it("leaves a successful automated review in Code Review without clearing a late reassignment", async () => {
    execCodexMock
      .mockResolvedValueOnce({ success: true, output: "SECURITY: pass" })
      .mockResolvedValueOnce({ success: true, output: "REVIEW: pass" });
    resolveReviewerThreadsMock.mockResolvedValueOnce({
      status: 0,
      stdout: JSON.stringify({ reviewer: "lilreviewer", resolved: 3 }),
      stderr: "",
    });
    let currentDelegateId = "lil-reviewer-id";
    const emitActivity = vi.fn().mockImplementation(async (_sessionId, activity) => {
      if (activity?.type === "response") {
        currentDelegateId = "lil-coder-id";
      }
    });
    const updateIssue = vi.fn().mockResolvedValue(true);
    const ctx = {
      api: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
      linearApi: {
        getIssueDetails: vi.fn().mockImplementation(async () => ({
          title: "Human review required",
          delegate: { id: currentDelegateId },
          team: { id: "team-1" },
        })),
        emitActivity,
        createComment: vi.fn().mockResolvedValue("comment-1"),
        getTeamStates: vi.fn().mockResolvedValue([
          { id: "state-progress", name: "In Progress", type: "started" },
          { id: "state-review", name: "Code Review", type: "started" },
          { id: "state-deploy", name: "Ready to deploy", type: "started" },
        ]),
        updateIssue,
      },
      notify: vi.fn().mockResolvedValue(undefined),
      pluginConfig: {
        delegateRouting: {
          enabled: true,
          selfOwner: "review",
          owners: {
            delivery: "lil-coder-id",
            review: "lil-reviewer-id",
          },
          stateOwners: {
            "In Progress": "delivery",
            "Code Review": "review",
          },
        },
      },
    } as any;
    const dispatch = {
      issueId: "issue-human-gate",
      issueIdentifier: "CORE-HUMAN",
      issueTitle: "Human review required",
      worktreePath: "/tmp/openclaw-linear-human-review-test",
      branch: "CORE-HUMAN/review",
      tier: "medium",
      model: "test-model",
      status: "dispatched",
      dispatchedAt: "2026-07-17T10:00:00.000Z",
      attempt: 0,
      agentSessionId: "session-human-gate",
      containerName: "openclaw-linear-CORE-HUMAN",
      containerRepos: ["transaction-monitor-2"],
      reviewPullRequests: [{
        url: "https://github.com/littledata/transaction-monitor-2/pull/1700",
        repoName: "transaction-monitor-2",
        repository: "littledata/transaction-monitor-2",
        number: 1700,
      }],
    } as any;

    await runStatePlan(
      ctx,
      dispatch,
      resolveStatePlan({ name: "Code Review", type: "started" })!,
    );

    expect(execCodexMock).toHaveBeenCalledTimes(2);
    expect(execCodexMock.mock.calls[0][0].prompt).toContain("Security-gate this change");
    expect(execCodexMock.mock.calls[1][0].prompt).toContain(
      "the orchestrator will resolve your addressed threads",
    );
    expect(execCodexMock.mock.calls[1][0].prompt).toContain(
      "Independent code review, then final readiness gate",
    );
    expect(execCodexMock.mock.calls[1][0].prompt).toContain(
      "Another reviewer's pending approval, change request, or unresolved thread is evidence to inspect, never a reason by itself",
    );
    expect(inspectPullRequestReadinessMock).toHaveBeenCalledTimes(2);
    expect(resolveReviewerThreadsMock).toHaveBeenCalledTimes(1);
    expect(resolveReviewerThreadsMock).toHaveBeenCalledWith(
      "openclaw-linear-CORE-HUMAN",
      "transaction-monitor-2",
      "https://github.com/littledata/transaction-monitor-2/pull/1700",
      1700,
      expect.objectContaining({
        delegateRouting: expect.objectContaining({
          selfOwner: "review",
        }),
      }),
    );
    expect(updateIssue).not.toHaveBeenCalled();
    expect(emitActivity).toHaveBeenCalledWith(
      "session-human-gate",
      expect.objectContaining({
        type: "thought",
        body: expect.stringContaining("resolved 3 addressed review threads"),
      }),
    );
    expect(emitActivity).toHaveBeenCalledWith(
      "session-human-gate",
      expect.objectContaining({
        type: "response",
        body: expect.not.stringContaining("Moved to"),
      }),
    );
  });

  it("overrides an incorrect pass when live PR state has non-approval blockers", async () => {
    execCodexMock.mockResolvedValueOnce({ success: true, output: "REVIEW: pass" });
    inspectPullRequestReadinessMock
      .mockResolvedValueOnce({
        snapshot: { url: "https://github.com/littledata/repo/pull/1" },
        blockers: ["Check test finished with failure"],
        pendingChecks: [],
        context: "Final merge-gate findings:\n- failing test",
      })
      .mockResolvedValueOnce({
        snapshot: { url: "https://github.com/littledata/repo/pull/1" },
        blockers: ["Pull request has merge conflicts with its base branch", "Check test finished with failure"],
        context: "Technical blockers:\n- merge conflicts\n- failing test",
      });
    const emitActivity = vi.fn().mockResolvedValue(undefined);
    const updateIssue = vi.fn().mockResolvedValue(true);
    const ctx = {
      api: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
      linearApi: {
        getIssueDetails: vi.fn().mockResolvedValue({ title: "Blocked PR", team: { id: "team-1" } }),
        emitActivity,
        createComment: vi.fn().mockResolvedValue("comment-1"),
        updateIssue,
      },
      notify: vi.fn().mockResolvedValue(undefined),
      pluginConfig: {},
    } as any;
    const dispatch = {
      issueId: "issue-blocked",
      issueIdentifier: "CORE-BLOCKED",
      issueTitle: "Blocked PR",
      worktreePath: "/tmp/openclaw-linear-blocked-review-test",
      branch: "CORE-BLOCKED/review",
      tier: "medium",
      model: "test-model",
      status: "dispatched",
      dispatchedAt: "2026-07-18T10:00:00.000Z",
      attempt: 0,
      agentSessionId: "session-blocked",
      containerName: "openclaw-linear-CORE-BLOCKED",
      containerRepos: ["repo"],
      reviewPullRequests: [{
        url: "https://github.com/littledata/repo/pull/1",
        repoName: "repo",
        repository: "littledata/repo",
        number: 1,
      }],
    } as any;

    await runStatePlan(ctx, dispatch, {
      stateLabel: "code-review",
      phases: [{ type: "review", role: "apex-reviewer", gate: true }],
      onSuccess: null,
    });

    expect(execCodexMock).toHaveBeenCalledTimes(1);
    expect(execCodexMock.mock.calls[0][0].prompt).toContain(
      "Do not stop early, shorten the review, or publish a CI-only verdict",
    );
    expect(execCodexMock.mock.calls[0][0].prompt).toContain(
      "Only when the code would otherwise pass",
    );
    expect(resolveReviewerThreadsMock).toHaveBeenCalledTimes(1);
    expect(publishPullRequestReviewMock).toHaveBeenCalledWith(
      "openclaw-linear-CORE-BLOCKED",
      "repo",
      "https://github.com/littledata/repo/pull/1",
      expect.stringContaining("Pull request has merge conflicts with its base branch"),
      false,
      {},
    );
    expect(completeDispatchMock).toHaveBeenCalledWith(
      "CORE-BLOCKED",
      expect.objectContaining({ status: "failed" }),
      undefined,
    );
    expect(emitActivity).toHaveBeenCalledWith(
      "session-blocked",
      expect.objectContaining({
        type: "thought",
        body: expect.stringContaining("final readiness gate"),
      }),
    );
    const rejection = emitActivity.mock.calls
      .map((call) => call[1])
      .find((activity) => activity?.type === "response")?.body;
    expect(rejection).toContain(
      "## Apex Reviewer rejected [PR #1](https://github.com/littledata/repo/pull/1)",
    );
    expect(rejection).toContain("### Findings");
    expect(rejection).not.toContain("review:apex-reviewer");
    expect(rejection).not.toContain("Blocked at");
  });

  it("starts the substantive code review while required checks are pending", async () => {
    execCodexMock
      .mockResolvedValueOnce({ success: true, output: "SECURITY: pass" })
      .mockResolvedValueOnce({ success: true, output: "REVIEW: pass" });
    inspectPullRequestReadinessMock.mockResolvedValue({
      snapshot: { url: "https://github.com/littledata/repo/pull/2" },
      blockers: [],
      pendingChecks: ["check test is in_progress"],
      context: "PENDING CHECKS:\n- test",
    });
    const emitActivity = vi.fn().mockResolvedValue(undefined);
    const updateIssue = vi.fn().mockResolvedValue(true);
    const ctx = {
      api: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
      linearApi: {
        getIssueDetails: vi.fn().mockResolvedValue({ title: "Pending PR", team: { id: "team-1" } }),
        emitActivity,
        createComment: vi.fn().mockResolvedValue("comment-1"),
        updateIssue,
      },
      notify: vi.fn().mockResolvedValue(undefined),
      pluginConfig: { prChecksWaitTimeoutSec: 0 },
    } as any;
    const dispatch = {
      issueId: "issue-pending",
      issueIdentifier: "CORE-PENDING",
      issueTitle: "Pending PR",
      worktreePath: "/tmp/openclaw-linear-pending-review-test",
      branch: "CORE-PENDING/review",
      tier: "medium",
      model: "test-model",
      status: "dispatched",
      dispatchedAt: "2026-07-18T10:00:00.000Z",
      attempt: 0,
      agentSessionId: "session-pending",
      containerName: "openclaw-linear-CORE-PENDING",
      containerRepos: ["repo"],
      reviewPullRequests: [{
        url: "https://github.com/littledata/repo/pull/2",
        repoName: "repo",
        repository: "littledata/repo",
        number: 2,
      }],
    } as any;

    await runStatePlan(ctx, dispatch, resolveStatePlan({ name: "Code Review", type: "started" })!);

    expect(execCodexMock).toHaveBeenCalledTimes(2);
    expect(execCodexMock.mock.calls[1][0].prompt).toContain("Checks still running");
    expect(execCodexMock.mock.calls[1][0].prompt).toContain("do not postpone review");
    expect(emitActivity).not.toHaveBeenCalledWith(
      "session-pending",
      expect.objectContaining({ type: "elicitation" }),
    );
  });

  it("uses the steerable embedded Codex harness for container-local review when opted in", async () => {
    runAgentMock.mockResolvedValue({ success: true, output: "SECURITY: pass" });
    const skillsDir = mkdtempSync(join(tmpdir(), "embedded-review-skills-"));
    const wardenSkillDir = join(skillsDir, "warden-audit");
    mkdirSync(wardenSkillDir, { recursive: true });
    writeFileSync(
      join(wardenSkillDir, "SKILL.md"),
      "---\nname: warden-audit\n---\nInspect authorization boundaries.",
    );
    const emitActivity = vi.fn().mockResolvedValue(undefined);
    const updateIssue = vi.fn().mockResolvedValue(true);
    const ctx = {
      api: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
      linearApi: {
        getIssueDetails: vi.fn().mockResolvedValue({ title: "Review", team: { id: "team-1" } }),
        emitActivity,
        createComment: vi.fn().mockResolvedValue("comment-1"),
        updateIssue,
      },
      notify: vi.fn().mockResolvedValue(undefined),
      // Harness on → reviewers self-publish; opt into orchestrator publication
      // to exercise the fallback path in this test.
      pluginConfig: {
        enableCodexHarnessSteering: true,
        orchestratorPublishesReviews: true,
        skillsDir,
      },
    } as any;
    const dispatch = {
      issueId: "issue-1",
      issueIdentifier: "CORE-1750",
      issueTitle: "Review",
      worktreePath: "/tmp/openclaw-linear-review-test",
      branch: "CORE-1750/review",
      tier: "medium",
      model: "test-model",
      status: "dispatched",
      dispatchedAt: "2026-07-15T10:00:00.000Z",
      attempt: 0,
      agentSessionId: "session-1",
      containerName: "openclaw-linear-CORE-1750",
      containerRepos: ["transaction-monitor-2"],
      reviewPullRequests: [{
        url: "https://github.com/littledata/transaction-monitor-2/pull/1750",
        repoName: "transaction-monitor-2",
        repository: "littledata/transaction-monitor-2",
        number: 1750,
      }],
    } as any;

    await runStatePlan(ctx, dispatch, {
      stateLabel: "code-review",
      phases: [{ type: "review", role: "warden", gate: true }],
      onSuccess: null,
    });

    expect(execCodexMock).not.toHaveBeenCalled();
    expect(runAgentMock).toHaveBeenCalledWith(expect.objectContaining({
      agentId: "warden",
      abortKey: "issue-1",
      issueIdentifier: "CORE-1750",
      readOnly: true,
      streaming: expect.objectContaining({ agentSessionId: "session-1" }),
      extraSystemPrompt: expect.stringContaining("Inspect authorization boundaries."),
    }));
    expect(publishPullRequestReviewMock).toHaveBeenCalledTimes(1);
    rmSync(skillsDir, { recursive: true, force: true });
  });
});

describe("standalone (ticketless) review", () => {
  const linearCalls: string[] = [];
  const noLinear = new Proxy({}, {
    get(_target, property) {
      if (property === "then") return undefined;
      return async () => {
        linearCalls.push(String(property));
        return undefined;
      };
    },
  });
  const ctx = () => ({
    api: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
    linearApi: noLinear,
    notify: vi.fn().mockResolvedValue(undefined),
    pluginConfig: {},
  }) as any;
  const dispatch = () => ({
    issueId: "review-request-r1",
    issueIdentifier: "PR-ld-shopify-1942",
    issueTitle: "Pull request littledata/ld-shopify#1942 (no Linear ticket)",
    worktreePath: "/tmp/openclaw-linear-standalone-review",
    branch: "review/PR-ld-shopify-1942",
    tier: "small",
    model: "review",
    status: "working",
    dispatchedAt: "2026-11-27T10:00:00.000Z",
    attempt: 0,
    containerName: "openclaw-linear-PR-ld-shopify-1942",
    containerRepos: ["ld-shopify"],
    reviewPullRequests: [{
      url: "https://github.com/littledata/ld-shopify/pull/1942",
      repoName: "ld-shopify",
      repository: "littledata/ld-shopify",
      number: 1942,
    }],
  }) as any;
  const issue = { id: "review-request-r1", identifier: "PR-ld-shopify-1942", title: "PR review" };
  const plan = () => resolveStatePlan({ name: "Code Review", type: "started" })!;

  beforeEach(() => {
    linearCalls.length = 0;
    execCodexMock.mockReset();
    checkoutPullRequestMock.mockReset().mockResolvedValue({ status: 0, stdout: "", stderr: "" });
    publishPullRequestReviewMock.mockReset().mockResolvedValue({ status: 0, stdout: "", stderr: "" });
    resolveReviewerThreadsMock.mockReset().mockResolvedValue({
      status: 0,
      stdout: JSON.stringify({ reviewer: "lilreviewer", resolved: 0 }),
      stderr: "",
    });
    inspectPullRequestReadinessMock.mockReset().mockResolvedValue({
      snapshot: {},
      blockers: [],
      pendingChecks: [],
      context: "PR merge readiness: no non-approval blockers",
    });
    updateDispatchProgressMock.mockReset();
    completeDispatchMock.mockReset();
  });

  it("runs Warden then Apex Reviewer without any Linear or dispatch-state call", async () => {
    execCodexMock
      .mockResolvedValueOnce({ success: true, output: "Nothing exploitable.\nSECURITY: pass" })
      .mockResolvedValueOnce({ success: true, output: "code review: skipped — ld-shopify admin-only (3 files)\nREVIEW: pass" });

    const outcome = await runStandaloneReview(ctx(), dispatch(), issue, plan());

    expect(outcome).toMatchObject({ status: "pass", verdicts: { warden: "pass", "apex-reviewer": "pass" } });
    expect(execCodexMock).toHaveBeenCalledTimes(2);
    expect(linearCalls).toEqual([]);
    expect(updateDispatchProgressMock).not.toHaveBeenCalled();
    expect(completeDispatchMock).not.toHaveBeenCalled();
  });

  it("never runs the approving reviewer after a Warden block", async () => {
    execCodexMock.mockResolvedValueOnce({
      success: true,
      output: "SECURITY: fail — unauthenticated admin endpoint exposes tokens",
    });

    const outcome = await runStandaloneReview(ctx(), dispatch(), issue, plan());

    expect(outcome.status).toBe("fail");
    expect(outcome.verdicts.warden).toMatch(/^fail — /);
    expect(outcome.verdicts["apex-reviewer"]).toBeUndefined();
    expect(outcome.summary).toMatch(/skipped after a blocking finding/);
    expect(execCodexMock).toHaveBeenCalledTimes(1);
    expect(linearCalls).toEqual([]);
  });

  it("reports an infrastructure failure without publishing a verdict", async () => {
    execCodexMock.mockResolvedValueOnce({ success: false, output: "codex app-server initialize timed out" });

    const outcome = await runStandaloneReview(ctx(), dispatch(), issue, plan());

    expect(outcome.status).toBe("error");
    expect(outcome.summary).toMatch(/could not run/);
    expect(publishPullRequestReviewMock).not.toHaveBeenCalled();
    expect(linearCalls).toEqual([]);
  });
});
