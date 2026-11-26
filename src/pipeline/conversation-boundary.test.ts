import { describe, expect, it } from "vitest";
import {
  boundaryRegexFallback,
  loadConversationalSystemPrompt,
  resolveConversationBoundaryAction,
} from "./conversation-boundary.js";

describe("conversation responsibility boundary", () => {
  it("keeps matching and general requests local", () => {
    expect(resolveConversationBoundaryAction("company", "company")).toEqual({ action: "local" });
    expect(resolveConversationBoundaryAction("development", "development")).toEqual({ action: "local" });
    expect(resolveConversationBoundaryAction("company", "general")).toEqual({ action: "local" });
  });

  it("redirects company and development questions to the owning profile", () => {
    expect(resolveConversationBoundaryAction("company", "development")).toEqual({
      action: "handoff",
      targetRole: "development",
      kind: "conversation",
    });
    expect(resolveConversationBoundaryAction("development", "company")).toEqual({
      action: "handoff",
      targetRole: "company",
      kind: "conversation",
    });
  });

  it("always routes implementation into the development delivery pipeline", () => {
    for (const role of ["company", "development"] as const) {
      expect(resolveConversationBoundaryAction(role, "implementation")).toEqual({
        action: "handoff",
        targetRole: "development",
        kind: "implementation",
      });
    }
  });

  it("uses a conservative fallback when classification is unavailable", () => {
    expect(boundaryRegexFallback("find this merchant's Intercom conversation").intent).toBe("company");
    expect(boundaryRegexFallback("please refactor the API module").intent).toBe("implementation");
    expect(boundaryRegexFallback("It should refresh daily").intent).toBe("implementation");
    expect(boundaryRegexFallback("try again, spawn the agent session if needed").intent).toBe("implementation");
    expect(boundaryRegexFallback("delegate this to LilCoder").intent).toBe("implementation");
    expect(boundaryRegexFallback("why does this TypeScript test fail?").intent).toBe("development");
    expect(boundaryRegexFallback("thanks!").intent).toBe("general");
  });

  it("loads the shipped role prompts", () => {
    expect(loadConversationalSystemPrompt({ conversational: { role: "company" } })).toContain("LilAgent");
    expect(loadConversationalSystemPrompt({ conversational: { role: "development" } })).toContain("LilCoder");
  });
});
