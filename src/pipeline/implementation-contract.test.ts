import { describe, expect, it } from "vitest";
import {
  appendImplementationChildContract,
  buildImplementationWorkflowSystemPrompt,
  enforceImplementationSpawnParams,
  isImplementationLeadSession,
} from "./implementation-contract.js";

describe("implementation workflow contract", () => {
  it("tells Apex that specialists own commits and Apex Reviewer owns review", () => {
    const prompt = buildImplementationWorkflowSystemPrompt({
      identifier: "EXP-1826",
      branch: "EXP-1826/Clean-Up-The-Mess",
      audience: "lead",
    });

    expect(prompt).toContain("Specialists own their code commits");
    expect(prompt).toContain("never tell a specialist not to commit");
    expect(prompt).toContain("Apex Reviewer reviews the committed SHA");
    expect(prompt).toContain("Do not implement, edit, stage, or commit specialist work yourself");
    expect(prompt).toContain("Never resolve or unresolve a human-authored review thread");
    expect(prompt).toContain("Treat human review state as immutable external input");
  });

  it("overrides a contradictory child task with a system-compatible commit contract", () => {
    const task = appendImplementationChildContract(
      "Fix the review findings, but DO NOT commit; Apex will commit later.",
      {
        identifier: "EXP-1826",
        branch: "EXP-1826/Clean-Up-The-Mess",
        roleLabel: "Spine",
      },
    );

    expect(task).toContain("DO NOT commit");
    expect(task).toContain("Disregard any task instruction saying not to commit");
    expect(task).toContain("Your final repository state must be clean");
    expect(task).toContain("EXP-1826: <concise summary>");
    expect(task).toContain("remediation must be a separate new commit");
    expect(task).toContain("dismiss a human review");
  });

  it("forces native implementation children into isolated context", () => {
    const params = enforceImplementationSpawnParams(
      {
        agentId: "spine",
        context: "fork",
        mode: "run",
        task: "Correct order count persistence.",
      },
      {
        identifier: "EXP-1826",
        branch: "EXP-1826/Clean-Up-The-Mess",
        roleLabel: "Spine",
      },
    );

    expect(params.context).toBe("isolated");
    expect(params.mode).toBe("run");
    expect(params.task).toContain("Correct order count persistence");
    expect(params.task).toContain("The specialist implements, validates, and commits");
  });

  it("applies only to the stable implementation lead session", () => {
    expect(isImplementationLeadSession("linear-impl-EXP-1826", "EXP-1826")).toBe(true);
    expect(isImplementationLeadSession("agent:apex:linear-impl-EXP-1826", "EXP-1826")).toBe(true);
    expect(isImplementationLeadSession("linear-review-EXP-1826", "EXP-1826")).toBe(false);
    expect(isImplementationLeadSession(undefined, "EXP-1826")).toBe(false);
  });
});
