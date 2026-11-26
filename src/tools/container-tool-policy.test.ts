import { describe, expect, it } from "vitest";
import {
  hostCodeToolBlockReason,
  reviewStateMutationBlockReason,
} from "./container-tool-policy.js";

describe("hostCodeToolBlockReason", () => {
  it("blocks native host read, mutation, and shell surfaces", () => {
    for (const name of ["bash", "functions.exec_command", "read_file", "apply_patch", "glob"]) {
      expect(hostCodeToolBlockReason(name)).toContain("container_snapshot");
    }
  });

  it("allows container and collaboration tools", () => {
    expect(hostCodeToolBlockReason("container_exec")).toBeNull();
    expect(hostCodeToolBlockReason("container_apply_patch")).toBeNull();
    expect(hostCodeToolBlockReason("sessions_spawn")).toBeNull();
  });
});

describe("reviewStateMutationBlockReason", () => {
  it("blocks thread resolution, review dismissal, and direct review submission", () => {
    for (const command of [
      "gh api graphql -f query='mutation { resolveReviewThread(input: {}) { clientMutationId } }'",
      "gh api -X PUT repos/littledata/repo/pulls/1/reviews/2/dismissals -f message=done",
      "gh pr review 1552 --approve",
    ]) {
      expect(reviewStateMutationBlockReason("container_exec", { command }, "relay")).toContain(
        "Review-state mutation is orchestrator-owned",
      );
    }
  });

  it("allows read-only PR inspection and non-container tools", () => {
    expect(
      reviewStateMutationBlockReason("container_exec", {
        command: "gh pr view 1552 --json reviewDecision,statusCheckRollup",
      }, "relay"),
    ).toBeNull();
    expect(
      reviewStateMutationBlockReason("container_read_file", {
        command: "resolveReviewThread",
      }, "relay"),
    ).toBeNull();
  });

  it("allows reviewers to submit verdicts but not mutate thread ownership", () => {
    expect(
      reviewStateMutationBlockReason(
        "container_exec",
        { command: "gh pr review 1552 --approve --body looks-good" },
        "apex-reviewer",
      ),
    ).toBeNull();
    expect(
      reviewStateMutationBlockReason(
        "container_exec",
        { command: "gh api graphql -f query='mutation { resolveReviewThread(input: {}) { clientMutationId } }'" },
        "apex-reviewer",
      ),
    ).toContain("Review-state mutation is orchestrator-owned");
  });
});
