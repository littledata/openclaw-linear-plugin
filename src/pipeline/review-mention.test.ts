import { describe, expect, it } from "vitest";
import { isReviewerHandoffRequest } from "./conversation-boundary.js";
import { extractPullRequestUrls, isReviewQuestion } from "./review-mention.js";

describe("LilReviewer mention classification", () => {
  it.each([
    "@LilReviewer review this",
    "@LilReviewer can you take another look?",
    "@LilReviewer please re-review, I fixed the audit target",
    "@LilReviewer",
    "@LilReviewer the target is the user changed, not the group",
    "@LilReviewer is https://github.com/littledata/ld-shopify/pull/1942 ok?",
    "@LilReviewer could you review the PR again?",
  ])("runs a review for %s", (message) => {
    expect(isReviewQuestion(message)).toBe(false);
  });

  it.each([
    "@LilReviewer why did you request changes?",
    "@LilReviewer what did you find in the review?",
    "@LilReviewer explain the warden finding",
    "@LilReviewer is the migration covered by tests?",
  ])("answers %s read-only", (message) => {
    expect(isReviewQuestion(message)).toBe(true);
  });

  it("extracts distinct PR URLs", () => {
    expect(extractPullRequestUrls(
      "see https://github.com/littledata/ld-shopify/pull/1942 and https://github.com/littledata/ld-shopify/pull/1942/ plus https://github.com/a/b/pull/2",
    )).toEqual([
      "https://github.com/littledata/ld-shopify/pull/1942",
      "https://github.com/a/b/pull/2",
    ]);
  });

  it("keeps a LilReviewer hand-off with the mentioned assistant", () => {
    expect(isReviewerHandoffRequest("can you get LilReviewer to review https://github.com/a/b/pull/1")).toBe(true);
    expect(isReviewerHandoffRequest("ask lil reviewer for a re-review")).toBe(true);
    expect(isReviewerHandoffRequest("review the PR")).toBe(false);
  });
});
