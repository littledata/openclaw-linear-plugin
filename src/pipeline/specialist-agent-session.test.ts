import { describe, expect, it, vi } from "vitest";
import {
  bindSpecialistRuntimeIdentity,
  claimSpecialistAgentSession,
  completeSpecialistAgentSession,
  createSpecialistAgentSession,
  getSpecialistByLinearSession,
  getSpecialistByRuntimeIdentity,
  parseSpecialistPlan,
  publishSpecialistPlanFromText,
} from "./specialist-agent-session.js";

function api() {
  return {
    createSessionOnIssue: vi.fn().mockResolvedValue({ sessionId: "child-linear-1" }),
    emitActivity: vi.fn().mockResolvedValue(undefined),
    updateSession: vi.fn().mockResolvedValue(undefined),
    completeSession: vi.fn().mockResolvedValue(undefined),
  };
}

describe("specialist AgentSessions", () => {
  it("creates a child session without an orchestrator-authored plan", async () => {
    const linear = api();
    const record = await createSpecialistAgentSession(linear, {
      issueId: "issue-child-1",
      issueIdentifier: "CORE-CHILD",
      parentAgentSessionId: "parent-linear-1",
      agentId: "spine",
      agentLabel: "Spine",
      childSessionKey: "agent:spine:child-1",
      task: "Refactor authentication",
      steps: ["remove legacy route", "add regression tests"],
    });
    expect(record?.agentSessionId).toBe("child-linear-1");
    expect(getSpecialistByRuntimeIdentity("agent:spine:child-1")).toBe(record);
    expect(linear.updateSession).not.toHaveBeenCalled();
    bindSpecialistRuntimeIdentity("run-child-1", record!);
    expect(getSpecialistByRuntimeIdentity("run-child-1")).toBe(record);
  });

  it("publishes the specialist's own numbered plan exactly once", async () => {
    const linear = api();
    await createSpecialistAgentSession(linear, {
      issueId: "issue-child-plan",
      issueIdentifier: "CORE-PLAN",
      parentAgentSessionId: "parent-plan",
      agentId: "spine",
      agentLabel: "Spine",
      childSessionKey: "agent:spine:plan",
      task: "Refactor authentication",
      steps: ["Apex private handoff"],
    });
    expect(parseSpecialistPlan("Plan:\n1. Inspect `AuthService`\n2. Update the route\n3. Run focused tests"))
      .toEqual(["Inspect `AuthService`", "Update the route", "Run focused tests"]);
    expect(parseSpecialistPlan(
      "Relay started the task. Plan: 1. Inspect PR #1552 and `.circleci/config.yml`. " +
      "2. Remove only the abandoned SQS orchestration. 3. Validate the CircleCI config and commit.",
    )).toEqual([
      "Inspect PR #1552 and `.circleci/config.yml`.",
      "Remove only the abandoned SQS orchestration.",
      "Validate the CircleCI config and commit.",
    ]);
    await expect(publishSpecialistPlanFromText(
      linear,
      "child-linear-1",
      "Plan:\n1. Inspect `AuthService`\n2. Update the route\n3. Run focused tests",
    )).resolves.toBe(true);
    expect(linear.updateSession).toHaveBeenCalledWith("child-linear-1", {
      plan: [
        { content: "Inspect `AuthService`", status: "inProgress" },
        { content: "Update the route", status: "pending" },
        { content: "Run focused tests", status: "pending" },
      ],
    });
    await expect(publishSpecialistPlanFromText(
      linear,
      "child-linear-1",
      "Plan:\n1. Replace it\n2. Replace tests",
    )).resolves.toBe(false);
  });

  it("claims the created webhook and completes the child plan/session", async () => {
    const linear = api();
    let resolveCreate!: (value: { sessionId: string }) => void;
    linear.createSessionOnIssue.mockReturnValue(new Promise((resolve) => { resolveCreate = resolve; }));
    const creating = createSpecialistAgentSession(linear, {
      issueId: "issue-child-race",
      issueIdentifier: "CORE-RACE",
      parentAgentSessionId: "parent-race",
      agentId: "forge",
      agentLabel: "Forge",
      childSessionKey: "agent:forge:race",
      task: "Update deployment",
      steps: [],
    });
    await vi.waitFor(() => expect(linear.createSessionOnIssue).toHaveBeenCalled());
    const claimed = claimSpecialistAgentSession("issue-child-race", "child-race");
    expect(claimed?.agentId).toBe("forge");
    resolveCreate({ sessionId: "child-race" });
    const record = await creating;
    expect(getSpecialistByLinearSession("child-race")).toBe(record);
    await completeSpecialistAgentSession(linear, record!, true);
    expect(record?.active).toBe(false);
    expect(linear.completeSession).toHaveBeenCalledWith(
      "child-race",
      expect.stringContaining("returned the result to Apex"),
    );
  });
});
