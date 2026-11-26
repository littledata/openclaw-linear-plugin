import { describe, expect, it } from "vitest";
import {
  evaluatePullRequestMergeReadiness,
  type PullRequestReadinessSnapshot,
} from "./github-pr-readiness.js";

const clean: PullRequestReadinessSnapshot = {
  url: "https://github.com/littledata/repo/pull/1",
  state: "OPEN",
  isDraft: false,
  mergeable: "MERGEABLE",
  mergeStateStatus: "BLOCKED",
  checks: [
    { name: "test", status: "COMPLETED", conclusion: "SUCCESS" },
    { name: "lint", status: "COMPLETED", conclusion: "NEUTRAL" },
  ],
  unresolvedReviewerThreads: 0,
  unresolvedExternalThreads: 0,
  externalChangesRequestedBy: [],
};

describe("evaluatePullRequestMergeReadiness", () => {
  it("ignores aggregate approval blocking while preserving a plain-language context", () => {
    const result = evaluatePullRequestMergeReadiness(clean);
    expect(result.blockers).toEqual([]);
    expect(result.context).toContain("Final merge-gate findings: none");
    expect(result.context).not.toContain("mergeStateStatus");
    expect(result.context).not.toContain("reviewDecision");
  });

  it("blocks conflicts, drafts, and a branch behind its base", () => {
    const result = evaluatePullRequestMergeReadiness({
      ...clean,
      isDraft: true,
      mergeable: "CONFLICTING",
      mergeStateStatus: "BEHIND",
    });
    expect(result.blockers).toEqual(expect.arrayContaining([
      "Pull request is still a draft",
      "Pull request has merge conflicts with its base branch",
      "Pull request branch must be updated from its base branch",
    ]));
  });

  it("blocks failed checks, separates pending checks, and accepts skipped checks", () => {
    const result = evaluatePullRequestMergeReadiness({
      ...clean,
      mergeStateStatus: "UNSTABLE",
      checks: [
        { name: "test", status: "COMPLETED", conclusion: "FAILURE" },
        { name: "deploy", status: "IN_PROGRESS" },
        { name: "optional", status: "COMPLETED", conclusion: "SKIPPED" },
      ],
    });
    expect(result.blockers).toContain("Check test finished with failure");
    expect(result.pendingChecks).toEqual(["check deploy is in_progress"]);
    expect(result.blockers).not.toContain("check deploy is in_progress");
    expect(result.blockers.join("\n")).not.toContain("optional");
    expect(result.context).toContain("consider only after completing the code review");
  });

  it("treats external change requests and unresolved human threads as review context", () => {
    const result = evaluatePullRequestMergeReadiness({
      ...clean,
      unresolvedReviewerThreads: 2,
      unresolvedExternalThreads: 1,
      externalChangesRequestedBy: ["lageorgem"],
    });
    expect(result.blockers).toEqual([]);
    expect(result.context).toContain("1 unresolved thread; requested changes from lageorgem");
    expect(result.context).toContain("context only");
    expect(result.context).toContain("do not require another reviewer to approve or resolve it");
  });

  it("does not let an aggregate blocked state veto an independent approval", () => {
    const result = evaluatePullRequestMergeReadiness({
      ...clean,
    });
    expect(result.blockers).toEqual([]);
  });

  it("classifies legacy failing commit statuses as failures rather than pending", () => {
    const result = evaluatePullRequestMergeReadiness({
      ...clean,
      checks: [{ name: "legacy-ci", status: "FAILURE", conclusion: "FAILURE" }],
    });
    expect(result.pendingChecks).toEqual([]);
    expect(result.blockers).toEqual(["Check legacy-ci finished with failure"]);
  });
});
