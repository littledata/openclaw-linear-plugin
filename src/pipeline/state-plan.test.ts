import { describe, it, expect } from "vitest";
import {
  resolveStatePlan,
  resolveTargetState,
  isReviewOnlyPlan,
  statePlanCompletionMessage,
  statePlanStartMessage,
  statePlanTitle,
  type StatePlan,
} from "./state-plan.js";

describe("isReviewOnlyPlan", () => {
  it("distinguishes review/QA plans from implementation plans", () => {
    expect(isReviewOnlyPlan(resolveStatePlan({ name: "Code Review", type: "started" }))).toBe(true);
    expect(isReviewOnlyPlan(resolveStatePlan({ name: "QA", type: "started" }))).toBe(true);
    expect(isReviewOnlyPlan(resolveStatePlan({ name: "In Progress", type: "started" }))).toBe(false);
    expect(isReviewOnlyPlan(null)).toBe(false);
  });
});

describe("resolveStatePlan — built-in matchers", () => {
  it("maps In Progress → implement", () => {
    const p = resolveStatePlan({ name: "In Progress", type: "started" })!;
    expect(p.title).toBe("implementation");
    expect(p.remediationTitle).toBe("code review remediation");
    expect(p.phases).toEqual([{ type: "plan-implement", agentId: "apex", kind: "plan-implement" }]);
    expect(p.onSuccess?.names).toContain("In Review");
    expect(p.onFailure?.names).toContain("In Progress");
    expect(p.clearDelegate).toBe(true);
  });

  it("maps Todo → implement", () => {
    const p = resolveStatePlan({ name: "Todo", type: "unstarted" })!;
    expect(p.phases[0].type).toBe("plan-implement");
  });

  it("maps In Review → code-review gates (checked before implement)", () => {
    const p = resolveStatePlan({ name: "In Review", type: "started" })!;
    expect(p.phases.map((x) => x.agentId)).toEqual(["warden", "apex-reviewer"]);
    expect(p.phases.every((x) => x.gate)).toBe(true);
    expect(p.onSuccess).toBeNull();
    // A failed review stays in Code Review; returning it to In Progress is manual.
    expect(p.onFailure).toBeNull();
  });

  it("never falls back to an arbitrary started state for built-in transitions", () => {
    const implementation = resolveStatePlan({ name: "In Progress", type: "started" })!;
    const review = resolveStatePlan({ name: "Code Review", type: "started" })!;
    const qa = resolveStatePlan({ name: "QA", type: "started" })!;

    expect(implementation.onSuccess?.type).toBeUndefined();
    expect(implementation.onFailure?.type).toBeUndefined();
    expect(review.onFailure?.type).toBeUndefined();
    expect(qa.onFailure?.type).toBeUndefined();
  });

  it("maps QA → proof (checked before implement even though type=started)", () => {
    const p = resolveStatePlan({ name: "QA", type: "started" })!;
    expect(p.phases).toEqual([{ type: "review", agentId: "proof", kind: "qa", gate: true }]);
    expect(p.onSuccess?.names).toContain("Done");
  });

  it("returns null for terminal, backlog, and post-review started states", () => {
    expect(resolveStatePlan({ name: "Done", type: "completed" })).toBeNull();
    expect(resolveStatePlan({ name: "Canceled", type: "canceled" })).toBeNull();
    expect(resolveStatePlan({ name: "Backlog", type: "backlog" })).toBeNull();
    expect(resolveStatePlan({ name: "Ready to deploy", type: "started" })).toBeNull();
    expect(resolveStatePlan({ name: "Deployed", type: "started" })).toBeNull();
  });

  it("keeps explicit implementation states routable", () => {
    expect(resolveStatePlan({ name: "Ready", type: "started" })?.stateLabel).toContain("implement");
    expect(resolveStatePlan({ name: "Ready for development", type: "started" })?.stateLabel).toContain(
      "implement",
    );
    expect(resolveStatePlan({ name: "In development", type: "started" })?.stateLabel).toContain(
      "implement",
    );
  });
});

describe("resolveStatePlan — config override", () => {
  const cfg = {
    statePlans: {
      "in progress": {
        title: "delivery",
        remediationTitle: "review correction",
        phases: ["plan-implement", "warden"],
        onSuccess: "Ready for Review",
        onFailure: ["Coding", "In Progress"],
        clearDelegate: false,
      },
      Shipping: {
        phases: [{ type: "product", role: "lumen" }],
      },
    },
  };

  it("overrides a built-in state by exact name (case-insensitive)", () => {
    const p = resolveStatePlan({ name: "In Progress", type: "started" }, cfg)!;
    expect(p.phases).toEqual([
      { type: "plan-implement", agentId: "apex", kind: "plan-implement" },
      { type: "review", agentId: "warden", kind: "review", gate: true },
    ]);
    expect(p.onSuccess?.names).toEqual(["Ready for Review"]);
    expect(p.onFailure?.names).toEqual(["Coding", "In Progress"]);
    expect(p.clearDelegate).toBe(false);
    expect(p.title).toBe("delivery");
    expect(p.remediationTitle).toBe("review correction");
  });

  it("adds a plan for a custom state name", () => {
    const p = resolveStatePlan({ name: "Shipping", type: "started" }, cfg)!;
    expect(p.phases).toEqual([{ type: "product", agentId: "lumen", role: "lumen", kind: "qa", gate: undefined }]);
  });

  it("treats a bare product role id as a product phase", () => {
    const p = resolveStatePlan(
      { name: "Discovery", type: "backlog" },
      { statePlans: { Discovery: { phases: ["helm"] } } },
    )!;
    expect(p.phases).toEqual([{ type: "product", agentId: "helm" }]);
  });

  it("falls back to matcher when config plan has no usable phases", () => {
    const p = resolveStatePlan(
      { name: "In Progress", type: "started" },
      { statePlans: { "In Progress": { phases: [] } } },
    )!;
    expect(p.phases[0].type).toBe("plan-implement");
  });
});

describe("state-plan lifecycle messages", () => {
  const implementation = resolveStatePlan({ name: "In Progress", type: "started" })!;
  const review = resolveStatePlan({ name: "In Code Review", type: "started" })!;

  it("uses configured titles without exposing state labels or Linear state names", () => {
    expect(statePlanStartMessage(implementation, "CORE-1525")).toBe(
      "Starting implementation for CORE-1525.",
    );
    expect(statePlanStartMessage(implementation, "CORE-1525", {
      reviewRemediation: true,
      linkedPullRequests: 1,
    })).toBe(
      "Starting code review remediation for CORE-1525 against 1 linked PR(s).",
    );
    expect(statePlanStartMessage(review, "CORE-1525", {
      linkedPullRequests: 1,
    })).toBe("Starting code review for CORE-1525 against 1 linked PR(s).");
  });

  it("formats completion with an optional workflow transition", () => {
    expect(statePlanCompletionMessage(implementation, {
      movedTo: "In Code Review",
    })).toBe(
      "Completed implementation - all phases passed. Moved to In Code Review.",
    );
    expect(statePlanCompletionMessage(review)).toBe(
      "Completed code review - all phases passed.",
    );
  });

  it("humanizes legacy state labels when no title was configured", () => {
    expect(statePlanTitle({
      stateLabel: "release-audit (Custom State)",
      phases: [],
      onSuccess: null,
    })).toBe("release audit");
  });
});

describe("resolveTargetState", () => {
  const states = [
    { id: "s1", name: "In Progress", type: "started" },
    { id: "s2", name: "In Review", type: "started" },
    { id: "s3", name: "Done", type: "completed" },
  ];

  it("matches by name first", () => {
    expect(resolveTargetState({ names: ["In Review"] }, states)).toEqual({ id: "s2", name: "In Review" });
  });

  it("contains-matches a longer board state name (Review → Design Review)", () => {
    const board = [
      { id: "a", name: "In Progress", type: "started" },
      { id: "b", name: "Design Review", type: "started" },
    ];
    expect(resolveTargetState({ names: ["In Review", "Code Review", "Review"] }, board)).toEqual({
      id: "b",
      name: "Design Review",
    });
  });

  it("prefers an exact match over a contains match", () => {
    const board = [
      { id: "a", name: "Design Review", type: "started" },
      { id: "b", name: "Review", type: "started" },
    ];
    expect(resolveTargetState({ names: ["Review"] }, board)).toEqual({ id: "b", name: "Review" });
  });

  it("falls back to type when no name matches", () => {
    expect(resolveTargetState({ names: ["Nope"], type: "completed" }, states)).toEqual({
      id: "s3",
      name: "Done",
    });
  });

  it("returns null when nothing matches", () => {
    expect(resolveTargetState({ names: ["Nope"] }, states)).toBeNull();
  });

  it("returns null for a null target", () => {
    expect(resolveTargetState(null, states)).toBeNull();
  });
});
