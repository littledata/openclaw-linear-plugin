import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  clearProfileSessionHandoff,
  getProfileSessionHandoff,
  saveProfileSessionHandoff,
  takeProfileSessionHandoff,
} from "./profile-session-handoff.js";

function mailboxPath(): string {
  return join(mkdtempSync(join(tmpdir(), "profile-handoff-")), "handoffs.json");
}

describe("profile session handoffs", () => {
  it("persists and consumes a cross-profile conversation exactly once", () => {
    const path = mailboxPath();
    const saved = saveProfileSessionHandoff({
      issueId: "issue-1",
      issueIdentifier: "CORE-1",
      fromRole: "company",
      targetRole: "development",
      kind: "conversation",
      instruction: "Explain this repository behavior.",
      sourceSessionId: "session-company",
    }, path);

    expect(getProfileSessionHandoff("issue-1", path)).toMatchObject({
      id: saved.id,
      targetRole: "development",
      kind: "conversation",
    });
    expect(takeProfileSessionHandoff("issue-1", path)?.id).toBe(saved.id);
    expect(takeProfileSessionHandoff("issue-1", path)).toBeUndefined();
  });

  it("replaces an older instruction and clears a failed delegation", () => {
    const path = mailboxPath();
    for (const instruction of ["old", "new"]) {
      saveProfileSessionHandoff({
        issueId: "issue-1",
        issueIdentifier: "CORE-1",
        fromRole: "development",
        targetRole: "company",
        kind: "conversation",
        instruction,
        sourceSessionId: "session-development",
      }, path);
    }
    expect(getProfileSessionHandoff("issue-1", path)?.instruction).toBe("new");
    clearProfileSessionHandoff("issue-1", path);
    expect(getProfileSessionHandoff("issue-1", path)).toBeUndefined();
  });
});
