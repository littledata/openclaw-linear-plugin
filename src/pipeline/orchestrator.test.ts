import { describe, it, expect, vi } from "vitest";
import {
  implementerUsesContainerAgent,
  orchestrationStartMessage,
  parseAssignments,
  parsePriorSessionPlan,
  collectPrChanges,
  waitForLinearPullRequestPublication,
} from "./orchestrator.js";

const issue = { id: "1", identifier: "CORE-9", title: "t" };

describe("orchestrationStartMessage", () => {
  const apex = { id: "apex", label: "Apex" };

  it("distinguishes a fresh implementation plan from review remediation", () => {
    expect(orchestrationStartMessage(apex, "plan")).toBe(
      "Apex is starting an implementation plan.",
    );
    expect(orchestrationStartMessage(apex, "plan", {
      kind: "review-remediation",
      status: "approved",
    })).toBe("Apex is starting a code review remediation plan.");
  });

  it("labels revised plans, implementation, and reviewer specialties", () => {
    expect(orchestrationStartMessage(apex, "plan", {
      kind: "initial",
      status: "replan",
    })).toBe("Apex is revising the implementation plan.");
    expect(orchestrationStartMessage(apex, "implement")).toBe(
      "Apex is starting implementation.",
    );
    expect(orchestrationStartMessage(
      { id: "apex-reviewer", label: "Apex Reviewer" },
      "review",
    )).toBe("Apex Reviewer is starting code review.");
    expect(orchestrationStartMessage(
      { id: "warden", label: "Warden" },
      "review",
    )).toBe("Warden is starting security review.");
    expect(orchestrationStartMessage(
      { id: "proof", label: "Proof" },
      "review",
    )).toBe("Proof is starting QA review.");
  });
});

describe("collectPrChanges", () => {
  const commit = (subject: string, changelog: string[], validation = ["npm test: pass"]) =>
    [`${subject}`, "", "Changelog:", ...changelog.map((c) => `- ${c}`), "", "Validation:", ...validation.map((v) => `- ${v}`)].join("\n");

  it("aggregates Changelog bullets across multiple commits, de-duplicated in order", () => {
    const commits = [
      commit("CORE-9: wire emitter", ["inject IMetricEmitter into preprocessor", "add topic resolvers"]),
      commit("CORE-9: self-review fix", ["add topic resolvers", "update test stubs for emit()"]),
    ];
    expect(collectPrChanges(commits, "CORE-9")).toEqual([
      "inject IMetricEmitter into preprocessor",
      "add topic resolvers",
      "update test stubs for emit()",
    ]);
  });

  it("stops at the Validation section and ignores its bullets", () => {
    const msg = commit("CORE-9: change", ["real change"], ["npm test: pass", "lint: pass"]);
    expect(collectPrChanges([msg], "CORE-9")).toEqual(["real change"]);
  });

  it("falls back to commit subjects (minus the identifier prefix) when no Changelog block exists", () => {
    const commits = ["CORE-9: plain subject only", "CORE-9: another change"];
    expect(collectPrChanges(commits, "CORE-9")).toEqual(["plain subject only", "another change"]);
  });

  it("returns an empty list for no commits", () => {
    expect(collectPrChanges([], "CORE-9")).toEqual([]);
  });
});

describe("waitForLinearPullRequestPublication", () => {
  const prUrl = "https://github.com/littledata/transaction-monitor-2/pull/1552";
  const details = (urls: string[]) => ({
    attachments: {
      nodes: urls.map((url, index) => ({ id: `attachment-${index}`, url })),
    },
  });

  it("confirms a newly opened PR only after it remains attached for the settlement window", async () => {
    const getIssueDetails = vi.fn()
      .mockResolvedValueOnce(details([prUrl]))
      .mockResolvedValueOnce(details([]))
      .mockResolvedValue(details([`${prUrl}?utm_source=linear`]));
    const ctx = {
      api: { logger: { warn: vi.fn() } },
      linearApi: { getIssueDetails },
      pluginConfig: {
        pullRequestSyncTimeoutMs: 150,
        pullRequestSyncPollMs: 5,
        pullRequestSettleMs: 15,
      },
    } as any;

    await expect(
      waitForLinearPullRequestPublication(ctx, "issue-1", [prUrl]),
    ).resolves.toBe(true);
    expect(getIssueDetails.mock.calls.length).toBeGreaterThanOrEqual(4);
  });

  it("fails closed when Linear never exposes the new PR attachment", async () => {
    const ctx = {
      api: { logger: { warn: vi.fn() } },
      linearApi: { getIssueDetails: vi.fn().mockResolvedValue(details([])) },
      pluginConfig: {
        pullRequestSyncTimeoutMs: 0,
        pullRequestSyncPollMs: 0,
        pullRequestSettleMs: 0,
      },
    } as any;

    await expect(
      waitForLinearPullRequestPublication(ctx, "issue-1", [prUrl]),
    ).resolves.toBe(false);
  });
});

describe("parseAssignments", () => {
  it("parses valid implementer assignments", () => {
    const out = JSON.stringify({ assignments: [
      {
        role: "spine",
        task: "Add the order-count endpoint to OrderService",
        steps: ["Add the OrderService query and response field", "Run the OrderService unit tests"],
      },
      {
        role: "prism",
        task: "Render order counts in the OrdersTable component",
        steps: ["Wire the OrdersTable count column to the API field", "Run the OrdersTable component specs"],
      },
    ] });
    expect(parseAssignments(out, issue)).toEqual([
      {
        role: "spine",
        task: "Add the order-count endpoint to OrderService",
        steps: ["Add the OrderService query and response field", "Run the OrderService unit tests"],
      },
      {
        role: "prism",
        task: "Render order counts in the OrdersTable component",
        steps: ["Wire the OrdersTable count column to the API field", "Run the OrdersTable component specs"],
      },
    ]);
  });

  it("lowercases and validates role ids, dropping unknown/empty", () => {
    const out = JSON.stringify({ assignments: [
      {
        role: "SPINE",
        task: "Correct the OrderRepository count query",
        steps: ["Update the OrderRepository filter", "Run the repository query tests"],
      },
      { role: "apex", task: "review", steps: ["inspect", "test"] },
      { role: "flux", task: "", steps: ["inspect", "test"] },
    ] });
    // apex is not an implementer; flux has empty task → both dropped, leaving spine
    expect(parseAssignments(out, issue)).toEqual([{
      role: "spine",
      task: "Correct the OrderRepository count query",
      steps: ["Update the OrderRepository filter", "Run the repository query tests"],
    }]);
  });

  it("rejects unparseable output instead of publishing a generic fallback", () => {
    expect(() => parseAssignments("no json here", issue)).toThrow(/no assignment JSON/i);
  });

  it("parses the step-by-step breakdown for an assignment", () => {
    const out = '{"assignments":[{"role":"spine","task":"Add counts to OrderService","steps":["add OrderRepository query"," run service tests ",""]}]}';
    expect(parseAssignments(out, issue)).toEqual([
      { role: "spine", task: "Add counts to OrderService", steps: ["add OrderRepository query", "run service tests"] },
    ]);
  });

  it("rejects missing or empty assignments", () => {
    expect(() => parseAssignments('{"notes":"hi"}', issue)).toThrow(/assignments array/i);
    expect(() => parseAssignments('{"assignments":[]}', issue)).toThrow(/assignments array/i);
  });

  it("extracts JSON embedded in prose", () => {
    const out = 'Here is my plan:\n{"assignments":[{"role":"forge","task":"Update the deployment Terraform module","steps":["Adjust the Lambda module inputs","Run terraform validate"]}]}\nDone.';
    expect(parseAssignments(out, issue)).toEqual([{
      role: "forge",
      task: "Update the deployment Terraform module",
      steps: ["Adjust the Lambda module inputs", "Run terraform validate"],
    }]);
  });

  it("rejects the old generic fallback even when it is valid JSON", () => {
    const out = JSON.stringify({ assignments: [{
      role: "spine",
      task: "Implement issue CORE-9 end to end.",
      steps: [
        "Read the issue and locate the affected code in the ticket container.",
        "Verify with the project's build/tests and commit on the ticket branch.",
      ],
    }] });
    expect(() => parseAssignments(out, issue)).toThrow(/task is generic/i);
  });

  it("requires both a concrete code target and validation", () => {
    const out = JSON.stringify({ assignments: [{
      role: "spine",
      task: "Correct order counting behavior",
      steps: ["Reconcile current behavior", "Update the expected result"],
    }] });
    expect(() => parseAssignments(out, issue)).toThrow(/concrete code area/i);
  });
});

describe("parsePriorSessionPlan", () => {
  it("recovers the explicit Apex wait rows and specialist steps", () => {
    expect(parsePriorSessionPlan([
      "- [completed] Formulate plan",
      "- [pending] Wait for Spine — Refactor authentication",
      "- [pending]     • remove legacy route",
      "- [pending]     • add regression tests",
      "- [pending] Apex reviews specialist work and validates the combined change",
    ].join("\n"))).toEqual([{
      role: "spine",
      task: "Refactor authentication",
      steps: ["remove legacy route", "add regression tests"],
    }]);
  });

  it("recovers the older nested specialist format", () => {
    expect(parsePriorSessionPlan([
      "- [pending] Implement",
      "- [pending] ↳ Forge",
      "- [pending]     • update the deployment chart",
    ].join("\n"))).toEqual([{
      role: "forge",
      task: "update the deployment chart",
      steps: ["update the deployment chart"],
    }]);
  });
});

describe("implementerUsesContainerAgent", () => {
  it("uses direct in-container Codex when workerBackend is codex", () => {
    expect(implementerUsesContainerAgent({ workerBackend: "codex" })).toBe(false);
  });

  it("uses the continuous container agent when Codex harness steering is enabled", () => {
    expect(implementerUsesContainerAgent({
      workerBackend: "codex",
      enableCodexHarnessSteering: true,
    })).toBe(true);
  });

  it("uses the embedded container agent by default or when configured", () => {
    expect(implementerUsesContainerAgent()).toBe(true);
    expect(implementerUsesContainerAgent({ workerBackend: "embedded" })).toBe(true);
  });
});
