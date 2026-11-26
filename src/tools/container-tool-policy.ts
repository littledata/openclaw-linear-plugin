/** Native host tools that must never inspect or mutate ticket code. */
const HOST_CODE_TOOLS = new Set([
  "exec",
  "exec_command",
  "bash",
  "shell",
  "process",
  "read",
  "read_file",
  "write",
  "write_file",
  "edit",
  "apply_patch",
  "grep",
  "glob",
  "find",
]);

/**
 * Return the deterministic block reason for a native host code tool.
 * Dynamic `container_*` tools are deliberately outside this set.
 * @param toolName - tool name reported by OpenClaw's native hook relay
 * @returns a block reason, or null when the tool is allowed
 */
export function hostCodeToolBlockReason(toolName: string): string | null {
  const leaf = toolName.toLowerCase().split(/[.:/]/).at(-1) ?? "";
  if (!HOST_CODE_TOOLS.has(leaf)) return null;
  return (
    `Host tool '${toolName}' is disabled for Linear coding sessions. ` +
    "Use container_snapshot/container_read_file/container_search_code for discovery, " +
    "container_apply_patch for edits, container_exec for exceptional commands, and " +
    "container_validate for final verification."
  );
}

const REVIEW_THREAD_OR_DISMISSAL_MUTATIONS = [
  /resolveReviewThread/i,
  /unresolveReviewThread/i,
  /dismissPullRequestReview/i,
  /pulls\/[0-9]+\/reviews\/[0-9]+\/dismissals/i,
];

const REVIEW_SUBMISSIONS = [
  /submitPullRequestReview/i,
  /\bgh\s+pr\s+review\b/i,
  /pulls\/[0-9]+\/reviews\b[\s\S]*\bevent\s*=\s*(APPROVE|REQUEST_CHANGES|COMMENT)/i,
];

const REVIEW_AGENTS = new Set(["apex-reviewer", "warden", "proof"]);

/**
 * Prevent LLM-issued container commands from mutating reviewer-owned state.
 * The orchestrator performs bot-owned reconciliation through a deterministic
 * path after a passing review; specialists must treat human review state as
 * immutable input.
 * @param toolName - tool name reported by OpenClaw
 * @param params - tool parameters containing the requested command
 * @param agentId - current agent identity, used to permit formal reviewer submissions
 * @returns a block reason, or null when the call is safe
 */
export function reviewStateMutationBlockReason(
  toolName: string,
  params: Record<string, unknown> | undefined,
  agentId?: string,
): string | null {
  if (toolName.toLowerCase().split(/[.:/]/).at(-1) !== "container_exec") return null;
  const command = typeof params?.command === "string" ? params.command : "";
  const mutatesThreadOrDismisses = REVIEW_THREAD_OR_DISMISSAL_MUTATIONS.some(
    (pattern) => pattern.test(command),
  );
  const submitsReview = REVIEW_SUBMISSIONS.some((pattern) => pattern.test(command));
  if (!mutatesThreadOrDismisses && (!submitsReview || REVIEW_AGENTS.has(agentId ?? ""))) {
    return null;
  }
  return (
    "Review-state mutation is orchestrator-owned. Do not resolve/unresolve review threads, " +
    "dismiss reviews, or submit a formal review from an implementation-agent tool call. " +
    "Implement the code change and report any remaining human or external review blocker to Apex."
  );
}
