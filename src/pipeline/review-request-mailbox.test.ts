import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ReviewRequestConflictError,
  claimIssueReviewRequest,
  claimNextPullRequestReview,
  deleteReviewRequest,
  enqueuePullRequestReview,
  findActiveIssueReviewRequest,
  findReviewRequest,
  finishReviewRequest,
  normalizePullRequestUrl,
  resolveReviewRequestMailboxPath,
  saveIssueReviewRequest,
} from "./review-request-mailbox.js";

function mailboxPath(): string {
  return join(mkdtempSync(join(tmpdir(), "review-requests-")), "requests.json");
}

const PR = "https://github.com/littledata/ld-shopify/pull/1942";

afterEach(() => {
  vi.useRealTimers();
});

describe("review request mailbox", () => {
  it("queues a pull-request review once and claims it", async () => {
    const path = mailboxPath();
    const queued = await enqueuePullRequestReview({ prUrl: PR, requestedBy: "lilagent", requestedVia: "slack" }, path);
    expect(queued.status).toBe("pending");
    expect(statSync(path).mode & 0o777).toBe(0o600);

    await expect(
      enqueuePullRequestReview({ prUrl: `${PR}/`, requestedBy: "lilcoder" }, path),
    ).rejects.toBeInstanceOf(ReviewRequestConflictError);

    const claimed = await claimNextPullRequestReview(path);
    expect(claimed).toMatchObject({ id: queued.id, status: "running" });
    expect(await claimNextPullRequestReview(path)).toBeUndefined();

    await finishReviewRequest(queued.id, {
      status: "done",
      securityVerdict: "pass",
      reviewVerdict: "pass",
      summary: "Warden: pass\nApex Reviewer: pass",
    }, path);
    expect(findReviewRequest({ prUrl: PR }, path)).toMatchObject({ status: "done", reviewVerdict: "pass" });

    // A finished review no longer blocks a new request for the same PR.
    await expect(enqueuePullRequestReview({ prUrl: PR, requestedBy: "lilagent" }, path)).resolves.toMatchObject({
      status: "pending",
    });
  });

  it("never hands an issue hand-off to the pull-request consumer", async () => {
    const path = mailboxPath();
    await saveIssueReviewRequest({ issueId: "issue-1", issueIdentifier: "CORE-1", requestedBy: "lilagent" }, path);
    expect(await claimNextPullRequestReview(path)).toBeUndefined();
    expect(findActiveIssueReviewRequest("issue-1", path)).toMatchObject({ status: "pending" });
    expect(await claimIssueReviewRequest("issue-1", path)).toMatchObject({ status: "running" });
    expect(await claimIssueReviewRequest("issue-1", path)).toBeUndefined();
  });

  it("replaces a pending issue hand-off but refuses one while a review runs", async () => {
    const path = mailboxPath();
    const first = await saveIssueReviewRequest({ issueId: "issue-1", requestedBy: "lilagent", instruction: "old" }, path);
    const second = await saveIssueReviewRequest({ issueId: "issue-1", requestedBy: "lilagent", instruction: "new" }, path);
    expect(findReviewRequest({ requestId: first.id }, path)).toBeUndefined();
    expect(findActiveIssueReviewRequest("issue-1", path)?.id).toBe(second.id);

    await claimIssueReviewRequest("issue-1", path);
    await expect(
      saveIssueReviewRequest({ issueId: "issue-1", requestedBy: "mention" }, path, { claim: true }),
    ).rejects.toBeInstanceOf(ReviewRequestConflictError);
  });

  it("fails a stale running claim and prunes week-old finished requests", async () => {
    const path = mailboxPath();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-20T10:00:00Z"));
    const stale = await enqueuePullRequestReview({ prUrl: PR, requestedBy: "lilagent" }, path);
    await claimNextPullRequestReview(path);
    const old = await saveIssueReviewRequest({ issueId: "issue-9", requestedBy: "lilagent" }, path);
    await deleteReviewRequest(old.id, path);
    const finished = await enqueuePullRequestReview({ prUrl: `${PR.replace("1942", "1")}`, requestedBy: "lilagent" }, path);
    await finishReviewRequest(finished.id, { status: "done" }, path);

    vi.setSystemTime(new Date("2026-11-20T12:30:00Z"));
    expect(findActiveIssueReviewRequest("nothing", path)).toBeUndefined();
    await enqueuePullRequestReview({ prUrl: PR.replace("1942", "2"), requestedBy: "lilagent" }, path);
    expect(findReviewRequest({ requestId: stale.id }, path)).toMatchObject({
      status: "failed",
      summary: expect.stringContaining("stale claim"),
    });

    vi.setSystemTime(new Date("2026-11-28T12:31:00Z"));
    await enqueuePullRequestReview({ prUrl: PR.replace("1942", "3"), requestedBy: "lilagent" }, path);
    expect(findReviewRequest({ requestId: finished.id }, path)).toBeUndefined();
  });

  it("ignores a stale running issue request when deciding routing", async () => {
    const path = mailboxPath();
    const request = await saveIssueReviewRequest({ issueId: "issue-1", requestedBy: "mention" }, path, { claim: true });
    const store = JSON.parse(readFileSync(path, "utf8"));
    store.requests[request.id].claimedAt = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
    writeFileSync(path, JSON.stringify(store));
    expect(findActiveIssueReviewRequest("issue-1", path)).toBeUndefined();
  });

  it("serializes concurrent writers", async () => {
    const path = mailboxPath();
    const urls = Array.from({ length: 12 }, (_, index) => PR.replace("1942", String(index + 1)));
    await Promise.all(urls.map((prUrl) => enqueuePullRequestReview({ prUrl, requestedBy: "lilagent" }, path)));
    const store = JSON.parse(readFileSync(path, "utf8"));
    expect(Object.keys(store.requests)).toHaveLength(12);
  });

  it("normalizes PR URLs and mailbox paths", () => {
    expect(normalizePullRequestUrl("https://github.com/Littledata/LD-Shopify/pull/7/")).toBe(
      "https://github.com/littledata/ld-shopify/pull/7",
    );
    expect(resolveReviewRequestMailboxPath("/srv/requests.json")).toBe("/srv/requests.json");
    expect(resolveReviewRequestMailboxPath("~/x.json")).toMatch(/\/x\.json$/);
    expect(resolveReviewRequestMailboxPath()).toMatch(/\.openclaw\/linear-review-requests\.json$/);
  });
});
