import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  findActiveIssueReviewRequest,
  findReviewRequest,
  saveIssueReviewRequest,
} from "../pipeline/review-request-mailbox.js";
import { createReviewRequestsTool } from "./review-requests-tool.js";

const PR = "https://github.com/littledata/ld-shopify/pull/1942";

function parseResult(result: any): any {
  const text = result?.content?.find((item: any) => item.type === "text")?.text;
  return text ? JSON.parse(text) : result?.details ?? result;
}

function setup(overrides: Record<string, unknown> = {}) {
  const mailboxPath = join(mkdtempSync(join(tmpdir(), "review-tool-")), "requests.json");
  const linear = {
    getIssueDetails: vi.fn().mockResolvedValue({
      id: "issue-1",
      identifier: "CORE-2023",
      state: { name: "In Progress" },
      delegate: null,
    }),
    updateIssue: vi.fn().mockResolvedValue(true),
  };
  const api = {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    pluginConfig: {
      conversational: { enabled: true, agentId: "main", role: "company" },
      reviewRequests: { enabled: true, mailboxPath },
      delegateRouting: {
        enabled: true,
        selfOwner: "triage",
        owners: { triage: "app-main", delivery: "app-coding", review: "app-review" },
      },
      ...overrides,
    },
  } as any;
  const linearApi = vi.fn(() => linear as any);
  return { api, linear, linearApi, mailboxPath };
}

async function run(tool: any, params: Record<string, unknown>) {
  return parseResult(await tool.execute("call-1", params));
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("review_requests tool", () => {
  it("queues a pull-request review from Slack without touching Linear", async () => {
    const { api, linearApi, mailboxPath } = setup();
    const tool = createReviewRequestsTool(api, { agentId: "main", messageChannel: "slack" } as any, { linearApi });

    const result = await run(tool, { action: "start", prUrl: PR, instruction: "focus on the migration" });

    expect(result).toMatchObject({ success: true, status: "pending" });
    expect(linearApi).not.toHaveBeenCalled();
    expect(findReviewRequest({ prUrl: PR }, mailboxPath)).toMatchObject({
      requestedBy: "lilagent",
      requestedVia: "slack",
      instruction: "focus on the migration",
      repo: "littledata/ld-shopify",
      prNumber: 1942,
    });

    const duplicate = await run(tool, { action: "start", prUrl: PR });
    expect(duplicate.error).toMatch(/already pending/);

    const status = await run(tool, { action: "status", requestId: result.requestId });
    expect(status).toMatchObject({ requestId: result.requestId, status: "pending", prUrl: PR });
  });

  it("delegates an issue to LilReviewer and records the hand-off first", async () => {
    const { api, linear, linearApi, mailboxPath } = setup();
    const tool = createReviewRequestsTool(api, { agentId: "main" } as any, { linearApi });

    const result = await run(tool, { action: "start", issueId: "CORE-2023", prUrl: PR });

    expect(result).toMatchObject({ success: true, identifier: "CORE-2023" });
    expect(linear.updateIssue).toHaveBeenCalledTimes(1);
    expect(linear.updateIssue).toHaveBeenCalledWith("issue-1", { delegateId: "app-review" });
    expect(findActiveIssueReviewRequest("issue-1", mailboxPath)).toMatchObject({
      status: "pending",
      prUrl: PR,
      issueIdentifier: "CORE-2023",
    });
  });

  it("cycles an idle LilReviewer delegate so Linear opens a new session", async () => {
    const { api, linear, linearApi } = setup();
    linear.getIssueDetails.mockResolvedValue({
      id: "issue-1",
      identifier: "CORE-2023",
      delegate: { id: "app-review", name: "LilReviewer" },
    });
    const tool = createReviewRequestsTool(api, { agentId: "main" } as any, { linearApi });

    await run(tool, { action: "start", issueId: "CORE-2023" });

    expect(linear.updateIssue.mock.calls).toEqual([
      ["issue-1", { delegateId: null }],
      ["issue-1", { delegateId: "app-review" }],
    ]);
  });

  it("refuses to override a human or another agent's delegation", async () => {
    const { api, linear, linearApi, mailboxPath } = setup();
    linear.getIssueDetails.mockResolvedValue({
      id: "issue-1",
      identifier: "CORE-2023",
      delegate: { id: "app-coding", name: "LilCoder" },
    });
    const tool = createReviewRequestsTool(api, { agentId: "main" } as any, { linearApi });

    const result = await run(tool, { action: "start", issueId: "CORE-2023" });

    expect(result.error).toMatch(/delegated to LilCoder/);
    expect(linear.updateIssue).not.toHaveBeenCalled();
    expect(findActiveIssueReviewRequest("issue-1", mailboxPath)).toBeUndefined();
  });

  it("refuses while a review of the issue is running", async () => {
    const { api, linear, linearApi, mailboxPath } = setup();
    await saveIssueReviewRequest({ issueId: "issue-1", requestedBy: "mention" }, mailboxPath, { claim: true });
    const tool = createReviewRequestsTool(api, { agentId: "main" } as any, { linearApi });

    const result = await run(tool, { action: "start", issueId: "CORE-2023" });

    expect(result.error).toMatch(/already reviewing/);
    expect(linear.updateIssue).not.toHaveBeenCalled();
  });

  it("removes the hand-off when Linear rejects the delegation", async () => {
    const { api, linear, linearApi, mailboxPath } = setup();
    linear.updateIssue.mockResolvedValue(false);
    const tool = createReviewRequestsTool(api, { agentId: "main" } as any, { linearApi });

    const result = await run(tool, { action: "start", issueId: "CORE-2023" });

    expect(result.error).toMatch(/did not delegate/);
    expect(findActiveIssueReviewRequest("issue-1", mailboxPath)).toBeUndefined();
  });

  it("validates input and enforces the profile gates", async () => {
    const { api, linearApi } = setup();
    const tool = createReviewRequestsTool(api, { agentId: "main" } as any, { linearApi });
    expect((await run(tool, { action: "start" })).error).toMatch(/needs a prUrl/);
    expect((await run(tool, { action: "start", prUrl: "https://github.com/a/b/issues/1" })).error).toMatch(
      /Not a GitHub pull request URL/,
    );
    expect((await run(tool, { action: "start", prUrl: `${PR}; rm -rf /` })).error).toMatch(/Not a GitHub/);

    const specialist = createReviewRequestsTool(api, { agentId: "warden" } as any, { linearApi });
    expect((await run(specialist, { action: "start", prUrl: PR })).error).toMatch(/reserved/);

    const disabled = setup({ reviewRequests: { enabled: false } });
    const off = createReviewRequestsTool(disabled.api, { agentId: "main" } as any, { linearApi });
    expect((await run(off, { action: "start", prUrl: PR })).error).toMatch(/disabled/);
  });

  it("records LilCoder as the requester on the development profile", async () => {
    const { api, linearApi, mailboxPath } = setup({
      conversational: { enabled: true, agentId: "main", role: "development" },
    });
    const tool = createReviewRequestsTool(api, { agentId: "main" } as any, { linearApi });
    await run(tool, { action: "start", prUrl: PR });
    expect(findReviewRequest({ prUrl: PR }, mailboxPath)?.requestedBy).toBe("lilcoder");
  });
});
