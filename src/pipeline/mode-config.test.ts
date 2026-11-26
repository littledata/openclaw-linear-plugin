import { describe, it, expect } from "vitest";
import {
  codingEnabled,
  conversationalEnabled,
  conversationalConfig,
  conversationalExtraToolsDeny,
  conversationalHandoffPath,
  conversationalHostRuntimeEnabled,
  conversationalCommentReply,
  conversationalRedirectOwner,
  conversationalRole,
  triageConfig,
  triageClearDelegateOnFinish,
  triageContextSettleMs,
  triageEnabled,
  triageStateEnabled,
  triageSlackMirrorEnabled,
} from "./mode-config.js";

describe("mode-config", () => {
  it("defaults both capabilities ON when unconfigured (back-compat)", () => {
    expect(codingEnabled(undefined)).toBe(true);
    expect(codingEnabled({})).toBe(true);
    expect(conversationalEnabled(undefined)).toBe(true);
    expect(conversationalEnabled({})).toBe(true);
  });

  it("coding profile: coding on, conversational off", () => {
    const cfg = { coding: { enabled: true }, conversational: { enabled: false } };
    expect(codingEnabled(cfg)).toBe(true);
    expect(conversationalEnabled(cfg)).toBe(false);
  });

  it("main profile: coding off, conversational on", () => {
    const cfg = { coding: { enabled: false }, conversational: { enabled: true } };
    expect(codingEnabled(cfg)).toBe(false);
    expect(conversationalEnabled(cfg)).toBe(true);
  });

  it("only enabled:false disables — other/absent values stay ON", () => {
    expect(codingEnabled({ coding: {} })).toBe(true);
    expect(conversationalEnabled({ conversational: { agentId: "main" } })).toBe(true);
    expect(codingEnabled({ coding: { enabled: false } })).toBe(false);
  });

  it("exposes conversational settings and dual comment-reply default (off)", () => {
    expect(conversationalConfig({ conversational: { agentId: "main" } }).agentId).toBe("main");
    // Default OFF: the session `response` activity already posts the threaded
    // comment, so dual output must be explicitly opted into.
    expect(conversationalCommentReply(undefined)).toBe(false);
    expect(conversationalCommentReply({ conversational: { commentReply: false } })).toBe(false);
    expect(conversationalCommentReply({ conversational: { commentReply: true } })).toBe(true);
    expect(conversationalHostRuntimeEnabled(undefined)).toBe(false);
    expect(conversationalHostRuntimeEnabled({ conversational: { allowHostRuntime: false } })).toBe(false);
    expect(conversationalHostRuntimeEnabled({ conversational: { allowHostRuntime: true } })).toBe(true);
  });

  it("exposes the cross-profile responsibility boundary", () => {
    const cfg = {
      conversational: {
        role: "development",
        redirectOwners: { company: "triage", development: "delivery" },
        handoffPath: "/tmp/profile-handoffs.json",
        extraToolsDeny: ["container_exec", "container_exec", ""],
      },
    };
    expect(conversationalRole(cfg)).toBe("development");
    expect(conversationalRedirectOwner(cfg, "company")).toBe("triage");
    expect(conversationalRedirectOwner(cfg, "development")).toBe("delivery");
    expect(conversationalHandoffPath(cfg)).toBe("/tmp/profile-handoffs.json");
    expect(conversationalExtraToolsDeny(cfg)).toEqual(["container_exec"]);
    expect(conversationalRole({ conversational: { role: "unknown" } })).toBeUndefined();
  });

  it("keeps triage opt-in and exposes its agent", () => {
    expect(triageEnabled(undefined)).toBe(false);
    expect(triageEnabled({ triage: { enabled: false } })).toBe(false);
    expect(triageEnabled({ triage: { enabled: true, agentId: "sift" } })).toBe(true);
    expect(triageConfig({ triage: { agentId: "sift" } }).agentId).toBe("sift");
    expect(triageContextSettleMs(undefined)).toBe(5_000);
    expect(triageContextSettleMs({ triage: { contextSettleMs: -1 } })).toBe(0);
    expect(triageContextSettleMs({ triage: { contextSettleMs: 60_000 } })).toBe(60_000);
    expect(triageContextSettleMs({ triage: { contextSettleMs: 120_000 } })).toBe(60_000);
    expect(triageSlackMirrorEnabled(undefined)).toBe(false);
    expect(triageSlackMirrorEnabled({ triage: { mirrorToSyncedSlackThread: true } })).toBe(true);
    expect(triageClearDelegateOnFinish(undefined)).toBe(true);
    expect(triageClearDelegateOnFinish({ triage: { clearDelegateOnFinish: true } })).toBe(true);
    expect(triageClearDelegateOnFinish({ triage: { clearDelegateOnFinish: false } })).toBe(false);
    expect(triageStateEnabled(undefined, "Triage")).toBe(true);
    expect(triageStateEnabled(undefined, "triage")).toBe(true);
    expect(triageStateEnabled(undefined, "To do")).toBe(false);
    expect(triageStateEnabled({ triage: { stateNames: ["Intake"] } }, "Intake")).toBe(true);
    expect(triageStateEnabled({ triage: { stateNames: ["Intake"] } }, "Triage")).toBe(false);
  });
});
