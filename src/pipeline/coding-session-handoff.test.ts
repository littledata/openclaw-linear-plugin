import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  clearCodingSessionHandoff,
  getCodingSessionHandoff,
  saveCodingSessionHandoff,
  takeCodingSessionHandoff,
} from "./coding-session-handoff.js";

function mailboxPath(): string {
  return join(mkdtempSync(join(tmpdir(), "coding-handoff-")), "handoffs.json");
}

describe("coding session handoffs", () => {
  it("persists and consumes an instruction exactly once", () => {
    const path = mailboxPath();
    const saved = saveCodingSessionHandoff({
      issueId: "issue-1",
      issueIdentifier: "EXP-1826",
      operation: "rename_branch",
      instruction: "Rename only.",
      targetBranch: "EXP-1826/Order-Count-Refactor",
    }, path);

    expect(getCodingSessionHandoff("issue-1", path)).toMatchObject({
      id: saved.id,
      operation: "rename_branch",
      targetBranch: "EXP-1826/Order-Count-Refactor",
    });
    expect(takeCodingSessionHandoff("issue-1", path)?.id).toBe(saved.id);
    expect(takeCodingSessionHandoff("issue-1", path)).toBeUndefined();
  });

  it("replaces stale handoffs and can clear a failed request", () => {
    const path = mailboxPath();
    saveCodingSessionHandoff({
      issueId: "issue-1",
      issueIdentifier: "EXP-1826",
      operation: "start",
      instruction: "Old request",
    }, path);
    saveCodingSessionHandoff({
      issueId: "issue-1",
      issueIdentifier: "EXP-1826",
      operation: "start",
      instruction: "New request",
    }, path);

    expect(getCodingSessionHandoff("issue-1", path)?.instruction).toBe("New request");
    clearCodingSessionHandoff("issue-1", path);
    expect(getCodingSessionHandoff("issue-1", path)).toBeUndefined();
  });
});

