import { describe, expect, it, vi } from "vitest";
import {
  resolveDelegateOwnerForState,
  routeDelegateForState,
  type DelegateRoutingConfig,
} from "./delegate-routing.js";

const config: DelegateRoutingConfig = {
  enabled: true,
  selfOwner: "triage",
  owners: { triage: "lil-agent-id", delivery: "vasile-id" },
  stateOwners: {
    Triage: "triage",
    "In Progress": "delivery",
    "Code Review": "delivery",
    QA: "delivery",
  },
};

const claimingConfig: DelegateRoutingConfig = {
  ...config,
  selfDelegateStates: ["Triage"],
};

describe("routeDelegateForState", () => {
  it("routes a three-profile coder-reviewer loop in both directions", async () => {
    const owners = {
      triage: "lil-agent-id",
      delivery: "lil-coder-id",
      review: "lil-reviewer-id",
    };
    const stateOwners = {
      Triage: "triage",
      "In Progress": "delivery",
      "In Code Review": "review",
    };
    const updateIssue = vi.fn().mockResolvedValue({});

    const toReviewer = await routeDelegateForState(
      { enabled: true, selfOwner: "delivery", owners, stateOwners },
      {
        id: "issue-review-loop",
        delegateId: "lil-coder-id",
        state: { name: "In Code Review" },
      },
      { getIssueDetails: vi.fn(), updateIssue },
    );
    const toCoder = await routeDelegateForState(
      { enabled: true, selfOwner: "review", owners, stateOwners },
      {
        id: "issue-review-loop",
        delegateId: "lil-reviewer-id",
        state: { name: "In Progress" },
      },
      { getIssueDetails: vi.fn(), updateIssue },
    );

    expect(toReviewer).toMatchObject({
      action: "transferred",
      fromOwner: "delivery",
      toOwner: "review",
    });
    expect(toCoder).toMatchObject({
      action: "transferred",
      fromOwner: "review",
      toOwner: "delivery",
    });
    expect(updateIssue).toHaveBeenNthCalledWith(1, "issue-review-loop", {
      delegateId: "lil-reviewer-id",
    });
    expect(updateIssue).toHaveBeenNthCalledWith(2, "issue-review-loop", {
      delegateId: "lil-coder-id",
    });
  });

  it("releases instead of handing work to a manual owner, but still hands off to others", async () => {
    const owners = {
      triage: "lil-agent-id",
      delivery: "lil-coder-id",
      review: "lil-reviewer-id",
    };
    const stateOwners = {
      Triage: "triage",
      "In Progress": "delivery",
      "In Code Review": "review",
    };
    const updateIssue = vi.fn().mockResolvedValue({});

    const fromReviewer = await routeDelegateForState(
      { enabled: true, selfOwner: "review", owners, stateOwners, manualOwners: ["delivery"] },
      { id: "issue-manual", delegateId: "lil-reviewer-id", state: { name: "In Progress" } },
      { getIssueDetails: vi.fn(), updateIssue },
    );
    const toReviewer = await routeDelegateForState(
      { enabled: true, selfOwner: "delivery", owners, stateOwners, manualOwners: ["delivery"] },
      { id: "issue-manual", delegateId: "lil-coder-id", state: { name: "In Code Review" } },
      { getIssueDetails: vi.fn(), updateIssue },
    );

    expect(fromReviewer).toEqual({
      action: "released",
      fromOwner: "review",
      toOwner: "delivery",
      state: "In Progress",
    });
    expect(toReviewer).toMatchObject({ action: "transferred", toOwner: "review" });
    expect(updateIssue).toHaveBeenNthCalledWith(1, "issue-manual", { delegateId: null });
    expect(updateIssue).toHaveBeenNthCalledWith(2, "issue-manual", { delegateId: "lil-reviewer-id" });
    expect(updateIssue).not.toHaveBeenCalledWith("issue-manual", { delegateId: "lil-coder-id" });
  });

  it("resolves state owners case-insensitively", () => {
    expect(resolveDelegateOwnerForState(
      { "In Code Review": "review" },
      "in code review",
    )).toBe("review");
  });

  it("hands a triage-owned delivery state to Vasile", async () => {
    const updateIssue = vi.fn().mockResolvedValue({});
    const result = await routeDelegateForState(
      config,
      {
        id: "issue-1",
        delegateId: "lil-agent-id",
        state: { name: "code review" },
      },
      { getIssueDetails: vi.fn(), updateIssue },
    );

    expect(result).toMatchObject({ action: "transferred", toOwner: "delivery" });
    expect(updateIssue).toHaveBeenCalledWith("issue-1", { delegateId: "vasile-id" });
  });

  it("does not touch unassigned, human-owned, or peer-owned tickets", async () => {
    const updateIssue = vi.fn();
    for (const delegateId of [undefined, "human-id", "vasile-id"]) {
      const getIssueDetails = vi.fn().mockResolvedValue({
        id: "issue-1",
        delegateId,
        state: { name: "In Progress" },
      });
      const result = await routeDelegateForState(
        config,
        { id: "issue-1", delegateId, state: { name: "In Progress" } },
        { getIssueDetails, updateIssue },
      );
      expect(result.action).toBe("ignored");
    }
    expect(updateIssue).not.toHaveBeenCalled();
  });

  it("self-delegates an un-delegated issue in an explicitly configured state", async () => {
    const updateIssue = vi.fn().mockResolvedValue({});
    const getIssueDetails = vi.fn().mockResolvedValue({
      id: "issue-1",
      state: { name: "triage" },
    });

    const result = await routeDelegateForState(
      claimingConfig,
      { id: "issue-1", state: { name: "Triage" } },
      { getIssueDetails, updateIssue },
    );

    expect(result).toMatchObject({
      action: "self-delegated",
      owner: "triage",
      delegateId: "lil-agent-id",
    });
    expect(updateIssue).toHaveBeenCalledWith("issue-1", {
      delegateId: "lil-agent-id",
    });
  });

  it("does not claim un-delegated issues outside its claim states or ownership", async () => {
    const updateIssue = vi.fn();

    for (const state of ["In Progress", "Code Review"]) {
      const result = await routeDelegateForState(
        claimingConfig,
        { id: `issue-${state}`, state: { name: state } },
        {
          getIssueDetails: vi.fn().mockResolvedValue({
            id: `issue-${state}`,
            state: { name: state },
          }),
          updateIssue,
        },
      );
      expect(result.action).toBe("ignored");
    }

    expect(updateIssue).not.toHaveBeenCalled();
  });

  it("keeps ownership when the state already belongs to this profile", async () => {
    const updateIssue = vi.fn();
    const result = await routeDelegateForState(
      config,
      { id: "issue-1", delegateId: "lil-agent-id", state: { name: "Triage" } },
      { getIssueDetails: vi.fn(), updateIssue },
    );
    expect(result.action).toBe("unchanged");
    expect(updateIssue).not.toHaveBeenCalled();
  });

  it("enriches sparse webhook data before routing", async () => {
    const updateIssue = vi.fn().mockResolvedValue({});
    const getIssueDetails = vi.fn().mockResolvedValue({
      id: "issue-1",
      delegate: { id: "lil-agent-id" },
      state: { name: "QA" },
    });
    const result = await routeDelegateForState(
      config,
      { id: "issue-1" },
      { getIssueDetails, updateIssue },
    );
    expect(result.action).toBe("transferred");
    expect(getIssueDetails).toHaveBeenCalledWith("issue-1");
  });
});
