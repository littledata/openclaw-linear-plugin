import { beforeEach, describe, expect, it, vi } from "vitest";

const { runAgentMock, execCodexMock, containerGitStatusMock, openPrMock, updateDispatchProgressMock, completeDispatchMock } = vi.hoisted(() => ({
  runAgentMock: vi.fn(),
  execCodexMock: vi.fn(),
  containerGitStatusMock: vi.fn(),
  openPrMock: vi.fn(),
  updateDispatchProgressMock: vi.fn(),
  completeDispatchMock: vi.fn(),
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
    containerGitStatus: containerGitStatusMock,
    openPrInContainer: openPrMock,
  };
});

vi.mock("./dispatch-state.js", () => ({
  updateDispatchProgress: updateDispatchProgressMock,
  completeDispatch: completeDispatchMock,
}));

import { runStatePlan, summarizeImplementationFailure } from "./orchestrator.js";
import { getPlanApproval, savePlanApproval, clearPlanApproval } from "./plan-approval-state.js";
import { clearCancel, requestCancel } from "./cancellation.js";

const VALID_APEX_PLAN = JSON.stringify({ assignments: [{
  role: "spine",
  task: "Correct order-count persistence in OrderRepository",
  steps: [
    "Trace order-count writes through OrderRepository and OrderStatisticsService",
    "Update the OrderRepository query and affected service contract",
    "Run the focused OrderRepository tests and TypeScript build",
  ],
}] });

describe("plan-implement no-change guard", () => {
  it("removes encoded tool payloads from implementation failures", () => {
    const encoded = Buffer.from("x".repeat(1_000)).toString("base64");
    expect(summarizeImplementationFailure(`Spine failed:\n\`\`\`\n${encoded}\n\`\`\``))
      .toBe("Spine failed: [tool output omitted]");
  });

  beforeEach(() => {
    runAgentMock.mockReset().mockResolvedValue({
      success: true,
      output: VALID_APEX_PLAN,
    });
    execCodexMock.mockReset().mockResolvedValue({ success: true, output: "Done" });
    containerGitStatusMock.mockReset().mockReturnValue({
      hasChanges: false,
      hasUncommitted: false,
      lastCommit: "abc base",
      lastCommitMessage: "base",
      commitsAhead: 0,
    });
    openPrMock.mockReset().mockResolvedValue("https://github.com/littledata/api/pull/1");
    updateDispatchProgressMock.mockReset().mockResolvedValue(undefined);
    completeDispatchMock.mockReset().mockResolvedValue(undefined);
  });

  it("does not launch Apex self-review after a successful but empty implementation", async () => {
    const createComment = vi.fn().mockResolvedValue("comment-1");
    const emitActivity = vi.fn().mockResolvedValue(undefined);
    const ctx = {
      api: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
      linearApi: {
        getIssueDetails: vi.fn().mockResolvedValue({ title: "Implement", team: { id: "team-1" } }),
        emitActivity,
        createComment,
      },
      notify: vi.fn().mockResolvedValue(undefined),
      pluginConfig: { workerBackend: "codex", maxReworkAttempts: 0, planApprovalGate: false },
    } as any;
    const dispatch = {
      issueId: "issue-1",
      issueIdentifier: "CORE-1748",
      issueTitle: "Implement",
      worktreePath: "/tmp/openclaw-linear-implementation-test",
      branch: "CORE-1748/work",
      tier: "medium",
      model: "test-model",
      status: "dispatched",
      dispatchedAt: "2026-07-14T10:00:00.000Z",
      attempt: 0,
      agentSessionId: "session-1",
      containerName: "openclaw-linear-CORE-1748",
      containerRepos: ["transaction-monitor-2"],
    } as any;

    await runStatePlan(ctx, dispatch, {
      stateLabel: "in-progress",
      phases: [{ type: "plan-implement" }],
      onSuccess: null,
    });

    expect(execCodexMock).toHaveBeenCalledTimes(1);
    expect(runAgentMock).toHaveBeenCalledTimes(1); // Apex plan only; no self-review.
    // Nothing was committed, so there is genuinely nothing to ship → still blocks.
    expect(openPrMock).not.toHaveBeenCalled();
    expect(createComment).not.toHaveBeenCalled();
    expect(emitActivity).toHaveBeenCalledWith(
      "session-1",
      expect.objectContaining({
        body: expect.stringContaining("without producing code changes"),
      }),
    );
  });

  it("does not publish when a fresh delegation adds no new commit", async () => {
    containerGitStatusMock.mockReturnValue({
      hasChanges: true,
      hasUncommitted: false,
      lastCommit: "def existing coder commit",
      lastCommitMessage: "CORE-REMEDIATE: existing\n\nChangelog:\n- code\n\nValidation:\n- test: pass",
      commitsAhead: 1,
    });
    const createComment = vi.fn().mockResolvedValue("comment-1");
    const emitActivity = vi.fn().mockResolvedValue(undefined);
    const ctx = {
      api: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
      linearApi: {
        getIssueDetails: vi.fn().mockResolvedValue({ title: "Remediate review", team: { id: "team-1" } }),
        emitActivity,
        createComment,
      },
      notify: vi.fn().mockResolvedValue(undefined),
      pluginConfig: { workerBackend: "codex", maxReworkAttempts: 0, planApprovalGate: false },
    } as any;
    const dispatch = {
      issueId: "issue-remediate",
      issueIdentifier: "CORE-REMEDIATE",
      issueTitle: "Remediate review",
      worktreePath: "/tmp/openclaw-linear-remediate-test",
      branch: "CORE-REMEDIATE/work",
      tier: "medium",
      model: "test-model",
      status: "dispatched",
      dispatchedAt: "2026-07-14T10:00:00.000Z",
      attempt: 0,
      agentSessionId: "session-remediate",
      containerName: "openclaw-linear-CORE-REMEDIATE",
      containerRepos: ["api"],
    } as any;

    await runStatePlan(ctx, dispatch, {
      stateLabel: "in-progress",
      phases: [{ type: "plan-implement" }],
      onSuccess: null,
    });

    expect(execCodexMock).toHaveBeenCalledTimes(1); // implementation only; no self-review
    // A new implementation delegation must produce its own explicit commit;
    // previously committed branch work cannot mask an empty agent turn.
    expect(openPrMock).not.toHaveBeenCalled();
    expect(createComment).not.toHaveBeenCalled();
    expect(emitActivity).toHaveBeenCalledWith(
      "session-remediate",
      expect.objectContaining({ body: expect.stringContaining("separate commit") }),
    );
  });

  it("fails finalization without attempting publication when remediation leaves a dirty tree", async () => {
    const base = {
      hasChanges: true,
      hasUncommitted: false,
      lastCommit: "bbb coder commit",
      lastCommitMessage: "EXP-1826: implement\n\nChangelog:\n- code\n\nValidation:\n- test: pass",
      commitsAhead: 1,
    };
    const dirty = {
      hasChanges: true,
      hasUncommitted: true,
      lastCommit: "bbb coder commit",
      lastCommitMessage: base.lastCommitMessage,
      commitsAhead: 1,
    };
    containerGitStatusMock.mockReset().mockReturnValueOnce(base).mockReturnValue(dirty);
    const createComment = vi.fn().mockResolvedValue("comment-1");
    const emitActivity = vi.fn().mockResolvedValue(undefined);
    const ctx = {
      api: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
      linearApi: {
        getIssueDetails: vi.fn().mockResolvedValue({ title: "Implement", team: { id: "team-1" } }),
        emitActivity,
        createComment,
      },
      notify: vi.fn().mockResolvedValue(undefined),
      pluginConfig: { workerBackend: "codex", maxReworkAttempts: 0, planApprovalGate: false },
    } as any;
    const dispatch = {
      issueId: "issue-dirty", issueIdentifier: "EXP-1826", issueTitle: "Implement",
      worktreePath: "/tmp/openclaw-linear-dirty-test", branch: "EXP-1826/work",
      tier: "medium", model: "test-model", status: "dispatched",
      dispatchedAt: "2026-07-17T10:00:00.000Z", attempt: 0, agentSessionId: "session-dirty",
      containerName: "openclaw-linear-EXP-1826", containerRepos: ["api"],
    } as any;

    await runStatePlan(ctx, dispatch, {
      stateLabel: "in-progress", phases: [{ type: "plan-implement" }], onSuccess: null,
    });

    expect(openPrMock).not.toHaveBeenCalled();
    expect(createComment).not.toHaveBeenCalled();
    expect(emitActivity).toHaveBeenCalledWith(
      "session-dirty",
      expect.objectContaining({ body: expect.stringContaining("publication was not attempted") }),
    );
  });

  it("does not review or publish an implementation with an invalid commit structure", async () => {
    const base = {
      hasChanges: false,
      hasUncommitted: false,
      lastCommit: "aaa base",
      lastCommitMessage: "base",
      commitsAhead: 0,
    };
    const invalid = {
      hasChanges: true,
      hasUncommitted: false,
      lastCommit: "bbb invalid",
      lastCommitMessage: "fix stuff",
      commitsAhead: 1,
    };
    containerGitStatusMock.mockReset().mockReturnValueOnce(base).mockReturnValue(invalid);
    const ctx = {
      api: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
      linearApi: {
        getIssueDetails: vi.fn().mockResolvedValue({ title: "Implement", team: { id: "team-1" } }),
        emitActivity: vi.fn().mockResolvedValue(undefined),
        createComment: vi.fn().mockResolvedValue("comment-1"),
      },
      notify: vi.fn().mockResolvedValue(undefined),
      pluginConfig: { workerBackend: "codex", maxReworkAttempts: 0, planApprovalGate: false },
    } as any;
    const dispatch = {
      issueId: "issue-structure", issueIdentifier: "CORE-STRUCTURE", issueTitle: "Implement",
      worktreePath: "/tmp/openclaw-linear-structure-test", branch: "CORE-STRUCTURE/work",
      tier: "medium", model: "test-model", status: "dispatched",
      dispatchedAt: "2026-07-17T10:00:00.000Z", attempt: 0, agentSessionId: "session-structure",
      containerName: "openclaw-linear-CORE-STRUCTURE", containerRepos: ["api"],
    } as any;

    await runStatePlan(ctx, dispatch, {
      stateLabel: "in-progress", phases: [{ type: "plan-implement" }], onSuccess: null,
    });

    expect(execCodexMock).toHaveBeenCalledTimes(1);
    expect(openPrMock).not.toHaveBeenCalled();
  });

  it("does not publish when HEAD changes after Apex Reviewer approval", async () => {
    const base = {
      hasChanges: false,
      hasUncommitted: false,
      lastCommit: "aaa base",
      lastCommitMessage: "base",
      commitsAhead: 0,
    };
    const reviewed = {
      hasChanges: true,
      hasUncommitted: false,
      lastCommit: "bbb reviewed",
      lastCommitMessage: "CORE-SHA: implement\n\nChangelog:\n- code\n\nValidation:\n- test: pass",
      commitsAhead: 1,
    };
    const changed = {
      ...reviewed,
      lastCommit: "ccc not-reviewed",
      commitsAhead: 2,
    };
    containerGitStatusMock
      .mockReset()
      .mockReturnValueOnce(base)
      .mockReturnValueOnce(reviewed)
      .mockReturnValue(changed);
    execCodexMock
      .mockReset()
      .mockResolvedValueOnce({ success: true, output: "Implemented." })
      .mockResolvedValueOnce({ success: true, output: "REVIEW: pass" });
    const ctx = {
      api: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
      linearApi: {
        getIssueDetails: vi.fn().mockResolvedValue({ title: "Implement", team: { id: "team-1" } }),
        emitActivity: vi.fn().mockResolvedValue(undefined),
        createComment: vi.fn().mockResolvedValue("comment-1"),
      },
      notify: vi.fn().mockResolvedValue(undefined),
      pluginConfig: { workerBackend: "codex", maxReworkAttempts: 0, planApprovalGate: false },
    } as any;
    const dispatch = {
      issueId: "issue-sha", issueIdentifier: "CORE-SHA", issueTitle: "Implement",
      worktreePath: "/tmp/openclaw-linear-sha-test", branch: "CORE-SHA/work",
      tier: "medium", model: "test-model", status: "dispatched",
      dispatchedAt: "2026-07-17T10:00:00.000Z", attempt: 0, agentSessionId: "session-sha",
      containerName: "openclaw-linear-CORE-SHA", containerRepos: ["api"],
    } as any;

    await runStatePlan(ctx, dispatch, {
      stateLabel: "in-progress", phases: [{ type: "plan-implement" }], onSuccess: null,
    });

    expect(openPrMock).not.toHaveBeenCalled();
    expect(ctx.api.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("reviewed commit changed before publication"),
    );
  });

  it("ships committed work when self-review keeps failing, attaching findings to the PR", async () => {
    const base = {
      hasChanges: false, hasUncommitted: false,
      lastCommit: "aaa base", lastCommitMessage: "base", commitsAhead: 0,
    };
    const coder = {
      hasChanges: true, hasUncommitted: false,
      lastCommit: "bbb coder commit",
      lastCommitMessage: "CORE-SHIP: implement\n\nChangelog:\n- code\n\nValidation:\n- test: pass",
      commitsAhead: 1,
    };
    containerGitStatusMock.mockReset().mockReturnValueOnce(base).mockReturnValue(coder);
    execCodexMock
      .mockReset()
      .mockResolvedValueOnce({ success: true, output: "Implemented the change." })
      .mockResolvedValueOnce({
        success: true,
        output: "Missing test coverage for the null path.\nREVIEW: fail — add tests",
    });
    const createComment = vi.fn().mockResolvedValue("comment-1");
    const emitActivity = vi.fn().mockResolvedValue(undefined);
    const ctx = {
      api: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
      linearApi: {
        getIssueDetails: vi.fn().mockResolvedValue({ title: "Implement", team: { id: "team-1" } }),
        emitActivity,
        createComment,
      },
      notify: vi.fn().mockResolvedValue(undefined),
      pluginConfig: { workerBackend: "codex", maxReworkAttempts: 0, planApprovalGate: false },
    } as any;
    const dispatch = {
      issueId: "issue-ship", issueIdentifier: "CORE-SHIP", issueTitle: "Implement",
      worktreePath: "/tmp/openclaw-linear-ship-test", branch: "CORE-SHIP/work",
      tier: "medium", model: "test-model", status: "dispatched",
      dispatchedAt: "2026-07-15T10:00:00.000Z", attempt: 0, agentSessionId: "session-ship",
      containerName: "openclaw-linear-CORE-SHIP", containerRepos: ["api"],
    } as any;

    await runStatePlan(ctx, dispatch, {
      stateLabel: "in-progress", phases: [{ type: "plan-implement" }], onSuccess: null,
    });

    // Self-review failed, but the committed work still ships — the human code
    // review is the real gate — and the findings ride along on the PR body.
    expect(openPrMock).toHaveBeenCalledOnce();
    const prBody = openPrMock.mock.calls[0][4];
    expect(prBody).toContain("Unresolved self-review findings");
    expect(prBody).toContain("Missing test coverage");
    expect(createComment).not.toHaveBeenCalled();
    expect(emitActivity).toHaveBeenCalledWith(
      "session-ship",
      expect.objectContaining({ body: expect.stringContaining("Implementation complete") }),
    );
  });

  it("confirms the Linear PR attachment before moving the issue to Code Review", async () => {
    const qaInstructions = `## QA Instructions

### Functional behavior
- [ ] Send an HTTP event and confirm the service accepts it successfully.

### Regression
- [ ] Invoke the existing Lambda path and confirm its response remains unchanged.`;
    runAgentMock
      .mockReset()
      .mockResolvedValueOnce({ success: true, output: VALID_APEX_PLAN })
      .mockResolvedValueOnce({ success: true, output: qaInstructions });
    const base = {
      hasChanges: false,
      hasUncommitted: false,
      lastCommit: "aaa base",
      lastCommitMessage: "base",
      commitsAhead: 0,
    };
    const coder = {
      hasChanges: true,
      hasUncommitted: false,
      lastCommit: "bbb coder commit",
      lastCommitMessage:
        "CORE-SYNC: implement\n\nChangelog:\n- add HTTP server\n\nValidation:\n- npm test: pass",
      commitsAhead: 1,
    };
    containerGitStatusMock
      .mockReset()
      .mockReturnValueOnce(base)
      .mockReturnValue(coder);
    execCodexMock
      .mockReset()
      .mockResolvedValueOnce({ success: true, output: "Implemented and committed." })
      .mockResolvedValueOnce({ success: true, output: "REVIEW: pass" });

    const order: string[] = [];
    let prOpened = false;
    let issueDescription = "Serve TMv2 over HTTP on Hetzner.";
    let qaWritten = false;
    let currentDelegateId = "lil-coder-id";
    openPrMock.mockImplementation(async () => {
      order.push("open-pr");
      prOpened = true;
      return "https://github.com/littledata/transaction-monitor-2/pull/1552";
    });
    const getIssueDetails = vi.fn().mockImplementation(async () => {
      order.push(qaWritten ? "qa-verified" : prOpened ? "attachment-confirmed" : "issue-read");
      return {
        id: "issue-sync",
        identifier: "CORE-SYNC",
        title: "Add HTTP server",
        description: issueDescription,
        delegate: { id: currentDelegateId },
        team: { id: "team-1" },
        attachments: {
          nodes: prOpened
            ? [{
              id: "attachment-1",
              url: "https://github.com/littledata/transaction-monitor-2/pull/1552",
            }]
            : [],
        },
      };
    });
    const updateIssue = vi.fn().mockImplementation(async (_issueId, input) => {
      if (input.description) {
        order.push("qa-written");
        issueDescription = input.description;
        qaWritten = true;
      } else {
        order.push("transition");
      }
      if (typeof input.delegateId === "string") {
        currentDelegateId = input.delegateId;
      }
      return true;
    });
    const updateSession = vi.fn().mockImplementation(async () => {
      order.push("session-pr-linked");
    });
    const ctx = {
      api: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
      linearApi: {
        getIssueDetails,
        getTeamStates: vi.fn().mockResolvedValue([
          { id: "state-review", name: "Code Review", type: "started" },
        ]),
        updateIssue,
        updateSession,
        emitActivity: vi.fn().mockResolvedValue(undefined),
        createComment: vi.fn().mockResolvedValue("comment-1"),
      },
      notify: vi.fn().mockResolvedValue(undefined),
      pluginConfig: {
        workerBackend: "codex",
        maxReworkAttempts: 0,
        planApprovalGate: false,
        pullRequestSyncTimeoutMs: 100,
        pullRequestSyncPollMs: 0,
        pullRequestSettleMs: 0,
        delegateRouting: {
          enabled: true,
          selfOwner: "delivery",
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
      issueId: "issue-sync",
      issueIdentifier: "CORE-SYNC",
      issueTitle: "Add HTTP server",
      worktreePath: "/tmp/openclaw-linear-sync-test",
      branch: "CORE-SYNC/Add-Http-Server",
      tier: "medium",
      model: "test-model",
      status: "dispatched",
      dispatchedAt: "2026-07-18T10:00:00.000Z",
      attempt: 0,
      agentSessionId: "session-sync",
      containerName: "openclaw-linear-CORE-SYNC",
      containerRepos: ["transaction-monitor-2"],
    } as any;

    await runStatePlan(ctx, dispatch, {
      stateLabel: "in-progress",
      phases: [{ type: "plan-implement" }],
      onSuccess: { names: ["Code Review"] },
    });

    expect(order).toEqual(expect.arrayContaining([
      "open-pr",
      "session-pr-linked",
      "attachment-confirmed",
      "qa-written",
      "transition",
    ]));
    expect(order.indexOf("open-pr")).toBeLessThan(order.indexOf("attachment-confirmed"));
    expect(order.indexOf("session-pr-linked")).toBeLessThan(order.indexOf("attachment-confirmed"));
    expect(order.indexOf("attachment-confirmed")).toBeLessThan(order.indexOf("qa-written"));
    expect(order.indexOf("qa-written")).toBeLessThan(order.indexOf("transition"));
    expect(updateSession).toHaveBeenCalledWith("session-sync", {
      addedExternalUrls: [{
        label: "transaction-monitor-2 PR",
        url: "https://github.com/littledata/transaction-monitor-2/pull/1552",
      }],
    });
    expect(updateIssue).toHaveBeenCalledWith("issue-sync", {
      description: `Serve TMv2 over HTTP on Hetzner.\n\n${qaInstructions}`,
    });
    expect(updateIssue).toHaveBeenCalledWith("issue-sync", {
      stateId: "state-review",
      delegateId: "lil-reviewer-id",
    });
    expect(updateIssue).not.toHaveBeenCalledWith("issue-sync", { delegateId: null });
  });

  it("moves to Code Review when LilCoder cannot produce valid QA Instructions", async () => {
    runAgentMock
      .mockReset()
      .mockResolvedValueOnce({ success: true, output: VALID_APEX_PLAN })
      .mockResolvedValueOnce({ success: true, output: "QA: test it" })
      .mockResolvedValueOnce({
        success: true,
        output: "## QA Instructions\n\n### Functional behavior\nVerify it manually",
      });
    const base = {
      hasChanges: false,
      hasUncommitted: false,
      lastCommit: "aaa base",
      lastCommitMessage: "base",
      commitsAhead: 0,
    };
    const coder = {
      hasChanges: true,
      hasUncommitted: false,
      lastCommit: "bbb coder commit",
      lastCommitMessage:
        "CORE-QA-GATE: implement\n\nChangelog:\n- add HTTP server\n\nValidation:\n- npm test: pass",
      commitsAhead: 1,
    };
    containerGitStatusMock
      .mockReset()
      .mockReturnValueOnce(base)
      .mockReturnValue(coder);
    execCodexMock
      .mockReset()
      .mockResolvedValueOnce({ success: true, output: "Implemented and committed." })
      .mockResolvedValueOnce({ success: true, output: "REVIEW: pass" });
    let prOpened = false;
    openPrMock.mockImplementation(async () => {
      prOpened = true;
      return "https://github.com/littledata/transaction-monitor-2/pull/1553";
    });
    const updateIssue = vi.fn().mockResolvedValue(true);
    const emitActivity = vi.fn().mockResolvedValue(undefined);
    const ctx = {
      api: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
      linearApi: {
        getIssueDetails: vi.fn().mockImplementation(async () => ({
          id: "issue-qa-gate",
          identifier: "CORE-QA-GATE",
          title: "Add HTTP server",
          description: "Serve TMv2 over HTTP on Hetzner.",
          team: { id: "team-1" },
          attachments: {
            nodes: prOpened
              ? [{
                  id: "attachment-1",
                  url: "https://github.com/littledata/transaction-monitor-2/pull/1553",
                }]
              : [],
          },
        })),
        getTeamStates: vi.fn().mockResolvedValue([
          { id: "state-review", name: "Code Review", type: "started" },
        ]),
        updateIssue,
        updateSession: vi.fn().mockResolvedValue(undefined),
        emitActivity,
        createComment: vi.fn().mockResolvedValue("comment-1"),
      },
      notify: vi.fn().mockResolvedValue(undefined),
      pluginConfig: {
        workerBackend: "codex",
        maxReworkAttempts: 0,
        planApprovalGate: false,
        unassignSelfOnFinish: false,
        pullRequestSyncTimeoutMs: 100,
        pullRequestSyncPollMs: 0,
        pullRequestSettleMs: 0,
      },
    } as any;
    const dispatch = {
      issueId: "issue-qa-gate",
      issueIdentifier: "CORE-QA-GATE",
      issueTitle: "Add HTTP server",
      worktreePath: "/tmp/openclaw-linear-qa-gate-test",
      branch: "CORE-QA-GATE/Add-Http-Server",
      tier: "medium",
      model: "test-model",
      status: "dispatched",
      dispatchedAt: "2026-07-19T10:00:00.000Z",
      attempt: 0,
      agentSessionId: "session-qa-gate",
      containerName: "openclaw-linear-CORE-QA-GATE",
      containerRepos: ["transaction-monitor-2"],
    } as any;

    await runStatePlan(ctx, dispatch, {
      stateLabel: "in-progress",
      phases: [{ type: "plan-implement" }],
      onSuccess: { names: ["Code Review"] },
    });

    expect(updateIssue).toHaveBeenCalledOnce();
    expect(updateIssue).toHaveBeenCalledWith("issue-qa-gate", { stateId: "state-review" });
    expect(emitActivity).toHaveBeenCalledWith(
      "session-qa-gate",
      expect.objectContaining({ body: expect.stringContaining("QA Instructions need human attention") }),
    );
  });

  it("moves to Code Review when Linear rejects the best-effort QA update", async () => {
    const qaInstructions = `## QA Instructions

### Functional behavior
- [ ] Send an HTTP event and confirm the service accepts it successfully.`;
    runAgentMock
      .mockReset()
      .mockResolvedValueOnce({ success: true, output: VALID_APEX_PLAN })
      .mockResolvedValueOnce({ success: true, output: qaInstructions });
    const base = {
      hasChanges: false,
      hasUncommitted: false,
      lastCommit: "aaa base",
      lastCommitMessage: "base",
      commitsAhead: 0,
    };
    const coder = {
      hasChanges: true,
      hasUncommitted: false,
      lastCommit: "bbb coder commit",
      lastCommitMessage:
        "CORE-QA-WRITE: implement\n\nChangelog:\n- add HTTP server\n\nValidation:\n- npm test: pass",
      commitsAhead: 1,
    };
    containerGitStatusMock
      .mockReset()
      .mockReturnValueOnce(base)
      .mockReturnValue(coder);
    execCodexMock
      .mockReset()
      .mockResolvedValueOnce({ success: true, output: "Implemented and committed." })
      .mockResolvedValueOnce({ success: true, output: "REVIEW: pass" });
    let prOpened = false;
    openPrMock.mockImplementation(async () => {
      prOpened = true;
      return "https://github.com/littledata/transaction-monitor-2/pull/1554";
    });
    const updateIssue = vi.fn().mockImplementation(async (_issueId, input) =>
      input.description ? false : true
    );
    const emitActivity = vi.fn().mockResolvedValue(undefined);
    const ctx = {
      api: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
      linearApi: {
        getIssueDetails: vi.fn().mockImplementation(async () => ({
          id: "issue-qa-write",
          identifier: "CORE-QA-WRITE",
          title: "Add HTTP server",
          description: "Serve TMv2 over HTTP on Hetzner.",
          team: { id: "team-1" },
          attachments: {
            nodes: prOpened
              ? [{
                  id: "attachment-1",
                  url: "https://github.com/littledata/transaction-monitor-2/pull/1554",
                }]
              : [],
          },
        })),
        getTeamStates: vi.fn().mockResolvedValue([
          { id: "state-review", name: "Code Review", type: "started" },
        ]),
        updateIssue,
        updateSession: vi.fn().mockResolvedValue(undefined),
        emitActivity,
        createComment: vi.fn().mockResolvedValue("comment-1"),
      },
      notify: vi.fn().mockResolvedValue(undefined),
      pluginConfig: {
        workerBackend: "codex",
        maxReworkAttempts: 0,
        planApprovalGate: false,
        unassignSelfOnFinish: false,
        pullRequestSyncTimeoutMs: 100,
        pullRequestSyncPollMs: 0,
        pullRequestSettleMs: 0,
      },
    } as any;
    const dispatch = {
      issueId: "issue-qa-write",
      issueIdentifier: "CORE-QA-WRITE",
      issueTitle: "Add HTTP server",
      worktreePath: "/tmp/openclaw-linear-qa-write-test",
      branch: "CORE-QA-WRITE/Add-Http-Server",
      tier: "medium",
      model: "test-model",
      status: "dispatched",
      dispatchedAt: "2026-07-19T10:00:00.000Z",
      attempt: 0,
      agentSessionId: "session-qa-write",
      containerName: "openclaw-linear-CORE-QA-WRITE",
      containerRepos: ["transaction-monitor-2"],
    } as any;

    await runStatePlan(ctx, dispatch, {
      stateLabel: "in-progress",
      phases: [{ type: "plan-implement" }],
      onSuccess: { names: ["Code Review"] },
    });

    expect(updateIssue).toHaveBeenCalledWith(
      "issue-qa-write",
      expect.objectContaining({ description: expect.stringContaining("## QA Instructions") }),
    );
    expect(updateIssue).toHaveBeenCalledWith("issue-qa-write", { stateId: "state-review" });
    expect(emitActivity).toHaveBeenCalledWith(
      "session-qa-write",
      expect.objectContaining({ body: expect.stringContaining("QA Instructions need human attention") }),
    );
  });

  it("continues a paused implementation through the stable OpenClaw session", async () => {
    runAgentMock
      .mockReset()
      .mockResolvedValueOnce({ success: true, output: "Continued the existing implementation." });
    execCodexMock.mockResolvedValueOnce({ success: true, output: "REVIEW: pass" });
    containerGitStatusMock.mockReturnValue({
      hasChanges: true,
      hasUncommitted: false,
      lastCommit: "def resumed work",
      lastCommitMessage: "CORE-RESUME: work\n\nChangelog:\n- code\n\nValidation:\n- test: pass",
      commitsAhead: 1,
    });
    const ctx = {
      api: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
      linearApi: {
        getIssueDetails: vi.fn().mockResolvedValue({ title: "Implement", team: { id: "team-1" } }),
        emitActivity: vi.fn().mockResolvedValue(undefined),
        createComment: vi.fn().mockResolvedValue("comment-1"),
      },
      notify: vi.fn().mockResolvedValue(undefined),
      pluginConfig: { workerBackend: "embedded", maxReworkAttempts: 0, planApprovalGate: false },
    } as any;
    const dispatch = {
      issueId: "issue-resume",
      issueIdentifier: "CORE-RESUME",
      issueTitle: "Implement",
      worktreePath: "/tmp/openclaw-linear-resume-test",
      branch: "CORE-RESUME/work",
      tier: "medium",
      model: "test-model",
      status: "paused",
      dispatchedAt: "2026-07-14T10:00:00.000Z",
      attempt: 0,
      phaseIndex: 0,
      agentSessionId: "linear-session-resume",
      containerName: "openclaw-linear-CORE-RESUME",
      containerRepos: ["api"],
    } as any;

    await runStatePlan(ctx, dispatch, {
      stateLabel: "in-progress",
      phases: [{ type: "plan-implement" }],
      onSuccess: null,
    }, {
      resume: true,
      resumeGuidance: "Continue, but leave Elasticsearch to infrastructure.",
    });

    expect(runAgentMock.mock.calls[0][0]).toMatchObject({
      sessionId: "linear-impl-CORE-RESUME",
      issueIdentifier: "CORE-RESUME",
      message: expect.stringContaining("Continue, but leave Elasticsearch to infrastructure."),
    });
    expect(runAgentMock.mock.calls[0][0].message).toContain("Continue the existing implementation");
    expect(runAgentMock.mock.calls[0][0].extraSystemPrompt).toContain("Specialists own their code commits");
    expect(runAgentMock.mock.calls[0][0].extraSystemPrompt).toContain("Apex Reviewer reviews the committed SHA");
    expect(execCodexMock).toHaveBeenCalledWith(expect.objectContaining({
      containerName: "openclaw-linear-CORE-RESUME",
      githubRole: undefined,
      prompt: expect.stringContaining("refs/openclaw/base..HEAD"),
    }));
    expect(openPrMock).toHaveBeenCalled();
  });

  it("requires self-review remediation to land as a separate commit", async () => {
    runAgentMock
      .mockReset()
      .mockResolvedValueOnce({ success: true, output: "Implemented and committed." })
      .mockResolvedValueOnce({ success: true, output: "Fixed the review finding in a new commit." });
    execCodexMock
      .mockReset()
      .mockResolvedValueOnce({
        success: true,
        output: "Found an unhandled null path.\nREVIEW: fail — handle the null path",
      })
      .mockResolvedValueOnce({ success: true, output: "REVIEW: pass" });

    const base = {
      hasChanges: false,
      hasUncommitted: false,
      lastCommit: "aaa base",
      lastCommitMessage: "base",
      commitsAhead: 0,
    };
    const coder = {
      hasChanges: true,
      hasUncommitted: false,
      lastCommit: "bbb coder commit",
      lastCommitMessage: "CORE-FIX: implement\n\nChangelog:\n- code\n\nValidation:\n- test: pass",
      commitsAhead: 1,
    };
    const remediation = {
      hasChanges: true,
      hasUncommitted: false,
      lastCommit: "ccc review remediation",
      lastCommitMessage: "CORE-FIX: remediate\n\nChangelog:\n- fix\n\nValidation:\n- test: pass",
      commitsAhead: 2,
    };
    containerGitStatusMock
      .mockReset()
      .mockReturnValueOnce(base)
      .mockReturnValueOnce(coder)
      .mockReturnValueOnce(coder)
      .mockReturnValueOnce(remediation)
      .mockReturnValueOnce(remediation);

    const ctx = {
      api: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
      linearApi: {
        getIssueDetails: vi.fn().mockResolvedValue({ title: "Implement", team: { id: "team-1" } }),
        emitActivity: vi.fn().mockResolvedValue(undefined),
        createComment: vi.fn().mockResolvedValue("comment-1"),
      },
      notify: vi.fn().mockResolvedValue(undefined),
      pluginConfig: { workerBackend: "embedded", maxReworkAttempts: 1, planApprovalGate: false },
    } as any;
    const dispatch = {
      issueId: "issue-fix",
      issueIdentifier: "CORE-FIX",
      issueTitle: "Implement",
      worktreePath: "/tmp/openclaw-linear-fix-test",
      branch: "CORE-FIX/work",
      tier: "medium",
      model: "test-model",
      status: "paused",
      dispatchedAt: "2026-07-14T10:00:00.000Z",
      attempt: 0,
      phaseIndex: 0,
      agentSessionId: "linear-session-fix",
      containerName: "openclaw-linear-CORE-FIX",
      containerRepos: ["api"],
    } as any;

    await runStatePlan(ctx, dispatch, {
      stateLabel: "in-progress",
      phases: [{ type: "plan-implement" }],
      onSuccess: null,
    }, {
      resume: true,
      resumeGuidance: "Finish the existing change.",
    });

    expect(runAgentMock).toHaveBeenCalledTimes(2);
    expect(runAgentMock.mock.calls[1][0].message).toContain("Found an unhandled null path");
    expect(runAgentMock.mock.calls[1][0].extraSystemPrompt).toContain("remediation must be a separate new commit");
    expect(openPrMock).toHaveBeenCalledOnce();
  });
});

describe("plan-approval gate", () => {
  const ISSUE = "issue-approval-gate";
  beforeEach(() => {
    clearCancel(ISSUE);
    clearPlanApproval(ISSUE);
    runAgentMock.mockReset().mockResolvedValue({
      success: true,
      output: VALID_APEX_PLAN,
    });
    execCodexMock.mockReset().mockResolvedValue({ success: true, output: "Done" });
    containerGitStatusMock.mockReset().mockReturnValue({
      hasChanges: false, hasUncommitted: false, lastCommit: "abc base", lastCommitMessage: "base", commitsAhead: 0,
    });
    openPrMock.mockReset().mockResolvedValue("https://github.com/littledata/api/pull/1");
    updateDispatchProgressMock.mockReset().mockResolvedValue(undefined);
    completeDispatchMock.mockReset().mockResolvedValue(undefined);
  });

  function ctxFor(emitActivity: any) {
    return {
      api: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
      linearApi: {
        getIssueDetails: vi.fn().mockResolvedValue({ title: "Implement", team: { id: "team-1" } }),
        emitActivity,
        createComment: vi.fn().mockResolvedValue("comment-1"),
      },
      notify: vi.fn().mockResolvedValue(undefined),
      pluginConfig: { workerBackend: "codex", maxReworkAttempts: 0, planApprovalGate: true },
    } as any;
  }
  const dispatch = () => ({
    issueId: ISSUE, issueIdentifier: "CORE-GATE", issueTitle: "Implement",
    worktreePath: "/tmp/openclaw-linear-gate-test", branch: "CORE-GATE/work",
    tier: "medium", model: "test-model", status: "dispatched",
    dispatchedAt: "2026-07-15T10:00:00.000Z", attempt: 0, agentSessionId: "session-1",
    containerName: "openclaw-linear-CORE-GATE", containerRepos: ["api"],
  }) as any;

  it("presents the plan and pauses before implementing on a fresh turn", async () => {
    const emitActivity = vi.fn().mockResolvedValue(undefined);
    await runStatePlan(ctxFor(emitActivity), dispatch(), {
      stateLabel: "in-progress", phases: [{ type: "plan-implement" }], onSuccess: null,
    });
    // Apex planned, plan presented for approval, NO implementation ran.
    expect(runAgentMock).toHaveBeenCalledTimes(1);
    expect(execCodexMock).not.toHaveBeenCalled();
    expect(openPrMock).not.toHaveBeenCalled();
    const elicitation = emitActivity.mock.calls.find((c: any[]) => c[1]?.type === "elicitation");
    expect(elicitation?.[1].body).toContain("approval");
    expect(getPlanApproval(ISSUE)?.status).toBe("pending");
    expect(getPlanApproval(ISSUE)?.kind).toBe("initial");
    clearPlanApproval(ISSUE);
  });

  it("routes approved review remediation through Apex without another approval", async () => {
    savePlanApproval({
      issueId: ISSUE,
      issueIdentifier: "CORE-GATE",
      agentSessionId: "review-session",
      sourceAgentSessionId: "review-session",
      status: "approved",
      kind: "review-remediation",
      reviewFindings: "Apex Reviewer: add coverage for the null order-count path",
      rounds: 0,
      createdAt: "2026-07-15T10:00:00.000Z",
    });
    const emitActivity = vi.fn().mockResolvedValue(undefined);

    await runStatePlan(ctxFor(emitActivity), dispatch(), {
      stateLabel: "in-progress", phases: [{ type: "plan-implement" }], onSuccess: null,
    });

    expect(runAgentMock).toHaveBeenCalledTimes(1);
    expect(runAgentMock.mock.calls[0][0].message).toContain("reviewer-requested remediation");
    expect(runAgentMock.mock.calls[0][0].message).toContain("null order-count path");
    expect(execCodexMock).toHaveBeenCalled();
    expect(emitActivity.mock.calls.some((call: any[]) => call[1]?.type === "elicitation")).toBe(false);
    expect(emitActivity.mock.calls.some((call: any[]) =>
      call[1]?.type === "thought" && /no second plan approval/i.test(call[1].body),
    )).toBe(true);
    expect(getPlanApproval(ISSUE)?.status).toBe("consumed");
    clearPlanApproval(ISSUE);
  });

  it("repairs stale review remediation that an older run marked for plan reuse", async () => {
    savePlanApproval({
      issueId: ISSUE,
      issueIdentifier: "CORE-GATE",
      agentSessionId: "old-session",
      sourceAgentSessionId: "review-session",
      status: "reuse_pending",
      kind: "review-remediation",
      reviewFindings: "Human review: remove the retired SQS orchestration",
      assignments: [{ role: "spine", task: "Obsolete initial implementation plan" }],
      rounds: 0,
      createdAt: "2026-07-15T10:00:00.000Z",
    });
    const emitActivity = vi.fn().mockResolvedValue(undefined);

    await runStatePlan(ctxFor(emitActivity), dispatch(), {
      stateLabel: "in-progress", phases: [{ type: "plan-implement" }], onSuccess: null,
    });

    expect(runAgentMock).toHaveBeenCalledOnce();
    expect(runAgentMock.mock.calls[0][0].message).toContain("reviewer-requested remediation");
    expect(runAgentMock.mock.calls[0][0].message).toContain("retired SQS orchestration");
    expect(runAgentMock.mock.calls[0][0].message).not.toContain("Obsolete initial implementation plan");
    expect(execCodexMock).toHaveBeenCalled();
    expect(emitActivity.mock.calls.some((call: any[]) => call[1]?.type === "elicitation")).toBe(false);
    expect(getPlanApproval(ISSUE)?.status).toBe("consumed");
    clearPlanApproval(ISSUE);
  });

  it("retries an empty planner result in a fresh Apex session before publishing", async () => {
    runAgentMock
      .mockReset()
      .mockResolvedValueOnce({ success: true, output: "(no output)" })
      .mockResolvedValueOnce({ success: true, output: VALID_APEX_PLAN });
    const emitActivity = vi.fn().mockResolvedValue(undefined);

    await runStatePlan(ctxFor(emitActivity), dispatch(), {
      stateLabel: "in-progress", phases: [{ type: "plan-implement" }], onSuccess: null,
    });

    expect(runAgentMock).toHaveBeenCalledTimes(2);
    const firstSession = runAgentMock.mock.calls[0][0].sessionId;
    const secondSession = runAgentMock.mock.calls[1][0].sessionId;
    expect(firstSession).toBe("linear-apex-CORE-GATE");
    expect(secondSession).toMatch(/^linear-apex-CORE-GATE-retry-/);
    expect(firstSession).not.toBe(secondSession);
    const retryThought = emitActivity.mock.calls.find((call: any[]) =>
      call[1]?.type === "thought" && /retrying in a fresh planning session/i.test(call[1].body),
    );
    expect(retryThought).toBeTruthy();
    const elicitation = emitActivity.mock.calls.find((call: any[]) => call[1]?.type === "elicitation");
    expect(elicitation?.[1].body).toContain("OrderRepository");
    clearPlanApproval(ISSUE);
  });

  it("treats STOP during Apex planning as paused without retrying or archiving", async () => {
    runAgentMock.mockReset().mockImplementation(async () => {
      requestCancel(ISSUE);
      return { success: false, output: "aborted by user" };
    });
    const emitActivity = vi.fn().mockResolvedValue(undefined);

    await runStatePlan(ctxFor(emitActivity), dispatch(), {
      stateLabel: "in-progress",
      phases: [{ type: "plan-implement" }],
      onSuccess: null,
    });

    expect(runAgentMock).toHaveBeenCalledTimes(1);
    expect(updateDispatchProgressMock).toHaveBeenLastCalledWith(
      "CORE-GATE",
      expect.objectContaining({ status: "paused", phaseIndex: 0 }),
      undefined,
    );
    expect(completeDispatchMock).not.toHaveBeenCalled();
    expect(emitActivity.mock.calls.some((call: any[]) =>
      call[1]?.type === "thought" && /retrying in a fresh planning session/i.test(call[1].body),
    )).toBe(false);
    clearCancel(ISSUE);
  });

  it("stops with an error instead of publishing a generic plan after two invalid attempts", async () => {
    runAgentMock.mockReset().mockResolvedValue({ success: true, output: "(no output)" });
    const emitActivity = vi.fn().mockResolvedValue(undefined);

    await runStatePlan(ctxFor(emitActivity), dispatch(), {
      stateLabel: "in-progress", phases: [{ type: "plan-implement" }], onSuccess: null,
    });

    expect(runAgentMock).toHaveBeenCalledTimes(2);
    expect(execCodexMock).not.toHaveBeenCalled();
    expect(emitActivity).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ type: "elicitation" }),
      expect.anything(),
    );
    expect(emitActivity).toHaveBeenCalledWith(
      "session-1",
      expect.objectContaining({
        type: "error",
        body: expect.stringContaining("could not produce a valid implementation plan"),
      }),
    );
    clearPlanApproval(ISSUE);
  });

  it("offers a previous plan before asking Apex to inspect and plan again", async () => {
    savePlanApproval({
      issueId: ISSUE,
      issueIdentifier: "CORE-GATE",
      agentSessionId: "session-previous",
      sourceAgentSessionId: "session-previous",
      status: "consumed",
      assignments: [{
        role: "spine",
        task: "Reuse the established authentication cleanup",
        steps: ["remove legacy route", "run focused tests"],
      }],
      rounds: 1,
      createdAt: "2026-07-15T09:00:00.000Z",
    });
    const emitActivity = vi.fn().mockResolvedValue(undefined);
    await runStatePlan(ctxFor(emitActivity), dispatch(), {
      stateLabel: "in-progress", phases: [{ type: "plan-implement" }], onSuccess: null,
    });
    expect(runAgentMock).not.toHaveBeenCalled();
    expect(execCodexMock).not.toHaveBeenCalled();
    const reuse = emitActivity.mock.calls.find((call: any[]) =>
      call[1]?.type === "elicitation" && /previous Apex plan/i.test(call[1].body),
    );
    expect(reuse?.[2]?.signalMetadata?.options).toEqual([
      { label: "Reuse previous plan", value: "reuse_previous_plan" },
      { label: "Create new plan", value: "create_new_plan" },
    ]);
    expect(getPlanApproval(ISSUE)?.status).toBe("reuse_pending");
    clearPlanApproval(ISSUE);
  });

  it("does not offer a generic plan persisted by an older deployment", async () => {
    savePlanApproval({
      issueId: ISSUE,
      issueIdentifier: "CORE-GATE",
      agentSessionId: "session-previous",
      sourceAgentSessionId: "session-previous",
      status: "consumed",
      assignments: [{
        role: "spine",
        task: "Implement issue CORE-GATE end to end.",
        steps: [
          "Read the issue and locate the affected code in the ticket container.",
          "Make the change, keeping it scoped to what the issue asks for.",
          "Verify with the project's build/tests and commit on the ticket branch.",
        ],
      }],
      rounds: 1,
      createdAt: "2026-07-15T09:00:00.000Z",
    });
    const emitActivity = vi.fn().mockResolvedValue(undefined);

    await runStatePlan(ctxFor(emitActivity), dispatch(), {
      stateLabel: "in-progress", phases: [{ type: "plan-implement" }], onSuccess: null,
    });

    expect(runAgentMock).toHaveBeenCalledTimes(1);
    expect(emitActivity.mock.calls.some((call: any[]) =>
      call[1]?.type === "elicitation" && /previous Apex plan/i.test(call[1].body),
    )).toBe(false);
    expect(emitActivity.mock.calls.some((call: any[]) =>
      call[1]?.type === "elicitation" && /Plan ready for your approval/i.test(call[1].body),
    )).toBe(true);
    clearPlanApproval(ISSUE);
  });

  it("implements the approved plan once the user signs off", async () => {
    savePlanApproval({
      issueId: ISSUE, issueIdentifier: "CORE-GATE", agentSessionId: "session-1",
      status: "approved", assignments: [{
        role: "spine",
        task: "Correct order-count persistence in OrderRepository",
        steps: ["Update the OrderRepository query", "Run the repository query tests"],
      }],
      rounds: 1, createdAt: "2026-07-15T10:00:00.000Z",
    });
    const emitActivity = vi.fn().mockResolvedValue(undefined);
    await runStatePlan(ctxFor(emitActivity), dispatch(), {
      stateLabel: "in-progress", phases: [{ type: "plan-implement" }], onSuccess: null,
    });
    // Approved plan → implementer ran (no re-plan needed), plan retained as a
    // reusable candidate for a later AgentSession.
    expect(execCodexMock).toHaveBeenCalled();
    expect(getPlanApproval(ISSUE)?.status).toBe("consumed");
    clearPlanApproval(ISSUE);
  });
});
