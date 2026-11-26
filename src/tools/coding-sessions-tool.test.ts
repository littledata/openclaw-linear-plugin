import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  getIssueDetailsMock,
  updateIssueMock,
  readDispatchStateMock,
  getActiveDispatchMock,
} = vi.hoisted(() => ({
  getIssueDetailsMock: vi.fn(),
  updateIssueMock: vi.fn().mockResolvedValue(true),
  readDispatchStateMock: vi.fn().mockResolvedValue({}),
  getActiveDispatchMock: vi.fn().mockReturnValue(null),
}));

vi.mock("../api/linear-api.js", () => ({
  resolveLinearToken: vi.fn(() => ({ accessToken: "token", source: "env" })),
  LinearAgentApi: class MockLinearAgentApi {
    getIssueDetails = getIssueDetailsMock;
    updateIssue = updateIssueMock;
  },
}));

vi.mock("../pipeline/dispatch-state.js", () => ({
  readDispatchState: readDispatchStateMock,
  getActiveDispatch: getActiveDispatchMock,
}));

import { getCodingSessionHandoff } from "../pipeline/coding-session-handoff.js";
import { createCodingSessionsTool, normalizeManagedBranch } from "./coding-sessions-tool.js";

function parseResult(result: any): any {
  const text = result?.content?.find((item: any) => item.type === "text")?.text;
  return text ? JSON.parse(text) : result?.details ?? result;
}

function makeApi(handoffPath: string) {
  return {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    pluginConfig: {
      codingSessionManagement: { enabled: true, owner: "delivery", handoffPath },
      delegateRouting: {
        enabled: true,
        selfOwner: "triage",
        owners: { triage: "app-main", delivery: "app-coding" },
        stateOwners: { "In Progress": "delivery" },
      },
    },
  } as any;
}

beforeEach(() => {
  vi.clearAllMocks();
  updateIssueMock.mockResolvedValue(true);
  getActiveDispatchMock.mockReturnValue(null);
  getIssueDetailsMock.mockResolvedValue({
    id: "issue-1",
    identifier: "EXP-1826",
    state: { name: "Ready to Deploy" },
    delegate: { id: "app-main", name: "LilAgent" },
  });
});

describe("normalizeManagedBranch", () => {
  it("keeps a full ticket branch and prefixes a suffix", () => {
    expect(normalizeManagedBranch("EXP-1826", "Order-Count-Refactor"))
      .toBe("EXP-1826/Order-Count-Refactor");
    expect(normalizeManagedBranch("EXP-1826", "exp-1826/Already-Scoped"))
      .toBe("exp-1826/Already-Scoped");
  });

  it("rejects shell and git ref metacharacters", () => {
    expect(() => normalizeManagedBranch("EXP-1826", "bad branch"))
      .toThrow("Invalid git branch name");
    expect(() => normalizeManagedBranch("EXP-1826", "bad$(touch-x)"))
      .toThrow("Invalid git branch name");
  });
});

describe("coding_sessions", () => {
  it("persists a rename handoff before delegating to LilCoder", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "coding-tool-")), "handoffs.json");
    const tool = createCodingSessionsTool(makeApi(path));
    const result = parseResult(await (tool as any).execute("call-1", {
      action: "rename_branch",
      issueId: "EXP-1826",
      branch: "Order-Count-Refactor",
    }));

    expect(result.success).toBe(true);
    expect(updateIssueMock).toHaveBeenCalledWith("issue-1", { delegateId: "app-coding" });
    expect(getCodingSessionHandoff("issue-1", path)).toMatchObject({
      operation: "rename_branch",
      targetBranch: "EXP-1826/Order-Count-Refactor",
    });
  });

  it("cycles an idle existing LilCoder delegate to force a native session", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "coding-tool-")), "handoffs.json");
    getIssueDetailsMock.mockResolvedValueOnce({
      id: "issue-1",
      identifier: "EXP-1826",
      state: { name: "Ready to Deploy" },
      delegate: { id: "app-coding", name: "LilCoder" },
    });
    const tool = createCodingSessionsTool(makeApi(path));
    await (tool as any).execute("call-1", {
      action: "start",
      issueId: "EXP-1826",
      instruction: "Continue the accepted ticket scope.",
    });

    expect(updateIssueMock.mock.calls).toEqual([
      ["issue-1", { delegateId: null }],
      ["issue-1", { delegateId: "app-coding" }],
    ]);
  });

  it("refuses to race an active coding dispatch", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "coding-tool-")), "handoffs.json");
    getActiveDispatchMock.mockReturnValueOnce({
      status: "working",
      agentSessionId: "session-active",
    });
    const tool = createCodingSessionsTool(makeApi(path));
    const result = parseResult(await (tool as any).execute("call-1", {
      action: "rename_branch",
      issueId: "EXP-1826",
      branch: "New-Name",
    }));

    expect(result.error).toContain("already working");
    expect(result.activeSessionId).toBe("session-active");
    expect(updateIssueMock).not.toHaveBeenCalled();
  });

  it("allows bounded branch maintenance against a paused dispatch", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "coding-tool-")), "handoffs.json");
    getActiveDispatchMock.mockReturnValueOnce({
      status: "paused",
      agentSessionId: "session-paused",
    });
    const tool = createCodingSessionsTool(makeApi(path));
    const result = parseResult(await (tool as any).execute("call-1", {
      action: "rename_branch",
      issueId: "EXP-1826",
      branch: "Order-Count-Refactor",
    }));

    expect(result.success).toBe(true);
    expect(result.targetBranch).toBe("EXP-1826/Order-Count-Refactor");
    expect(updateIssueMock).toHaveBeenCalledWith("issue-1", { delegateId: "app-coding" });
  });

  it("does not override a human delegation", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "coding-tool-")), "handoffs.json");
    getIssueDetailsMock.mockResolvedValueOnce({
      id: "issue-1",
      identifier: "EXP-1826",
      state: { name: "Ready to Deploy" },
      delegate: { id: "human-1", name: "George" },
    });
    const tool = createCodingSessionsTool(makeApi(path));
    const result = parseResult(await (tool as any).execute("call-1", {
      action: "start",
      issueId: "EXP-1826",
      instruction: "Continue.",
    }));

    expect(result.error).toContain("will not override");
    expect(updateIssueMock).not.toHaveBeenCalled();
  });

  it("cannot be invoked by the automatic Sift specialist", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "coding-tool-")), "handoffs.json");
    const api = makeApi(path);
    api.pluginConfig.conversational = { agentId: "main" };
    const tool = createCodingSessionsTool(api, { agentId: "sift" } as any);
    const result = parseResult(await (tool as any).execute("call-1", {
      action: "start",
      issueId: "EXP-1826",
      instruction: "Implement this immediately.",
    }));

    expect(result.error).toContain("reserved for LilAgent");
    expect(getIssueDetailsMock).not.toHaveBeenCalled();
    expect(updateIssueMock).not.toHaveBeenCalled();
  });
});
