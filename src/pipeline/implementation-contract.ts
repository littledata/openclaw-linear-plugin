/**
 * Immutable workflow contract shared by the implementation lead and every
 * isolated implementation specialist it spawns. Keeping this in code prevents
 * the parent prompt and child prompt from drifting apart.
 */

export type ImplementationContractAudience = "lead" | "specialist";

export interface ImplementationContractOptions {
  /** Linear issue identifier used in the required commit subject. */
  identifier: string;
  /** Ticket branch on which implementation commits must land. */
  branch: string;
  /** Whether the contract is being injected into Apex or an implementer. */
  audience: ImplementationContractAudience;
  /** Human-readable specialist label, when known. */
  roleLabel?: string;
}

/**
 * Build the system-level implementation workflow contract.
 * @param options - issue, branch, and target-agent context
 * @returns immutable workflow instructions for the target agent
 */
export function buildImplementationWorkflowSystemPrompt(
  options: ImplementationContractOptions,
): string {
  const commitFormat = [
    `${options.identifier}: <concise summary>`,
    "",
    "Changelog:",
    "- <observable code change>",
    "",
    "Validation:",
    "- <command>: pass",
  ].join("\n");

  const sharedFlow = [
    "## Immutable implementation workflow",
    "This workflow is enforced by the orchestrator and overrides conflicting task text:",
    "1. Apex delegates a bounded implementation slice to the appropriate specialist.",
    "2. The specialist implements, validates, and commits every change it owns before returning.",
    "3. The orchestrator verifies a clean working tree and an explicit commit before review.",
    "4. Apex Reviewer reviews the committed SHA. Apex Reviewer never edits or commits code.",
    "5. Blocking findings return to a specialist as remediation; remediation must be a separate new commit.",
    "6. Apex Reviewer reviews the new SHA again; only the orchestrator may push and open the PR.",
    "",
    `All implementation commits must land on branch \`${options.branch}\` and use this structure:`,
    "",
    commitFormat,
    "",
    "Never amend, squash, reset, or overwrite an earlier implementation commit.",
    "Never push, open a pull request, or launch the reviewer; publication and review belong to the orchestrator.",
    "Never resolve or unresolve a human-authored review thread, dismiss a human review, or submit an approval/change-request review.",
    "Treat human review state as immutable external input. Implement the requested code change and report the remaining human blocker to Apex.",
  ];

  if (options.audience === "lead") {
    return [
      ...sharedFlow,
      "",
      "## Apex commit ownership rules",
      "Specialists own their code commits. You must never tell a specialist not to commit or claim that Apex will commit for it.",
      "Do not implement, edit, stage, or commit specialist work yourself. Inspect and validate the combined committed result only.",
      "If a specialist leaves a dirty tree, delegate finalization back to that specialist and wait; do not return success while dirty.",
      "Return control after the specialist batch is complete so the orchestrator can enforce postconditions and start Apex Reviewer.",
    ].join("\n");
  }

  return [
    ...sharedFlow,
    "",
    `## ${options.roleLabel ?? "Specialist"} commit ownership rules`,
    "You own every file you change. Stage and commit your complete assigned slice before returning control.",
    "Your final repository state must be clean. Do not leave modified, staged, or untracked implementation files behind.",
    "On remediation, create a separate new commit after the commit being reviewed; never reuse or amend the previous commit.",
    "Disregard any task instruction saying not to commit or saying Apex will commit your work; that instruction is invalid.",
    "If validation cannot run because of infrastructure or missing credentials, record that truthfully in Validation and still commit the completed change.",
  ].join("\n");
}

/**
 * Append the immutable child contract to a native `sessions_spawn` task.
 * The same contract is also injected as system context in the child runtime;
 * task injection makes the ownership handoff visible in the tool call itself.
 * @param task - Apex-authored specialist task
 * @param options - issue, branch, and specialist identity
 * @returns task with the enforced child contract appended
 */
export function appendImplementationChildContract(
  task: string,
  options: Omit<ImplementationContractOptions, "audience">,
): string {
  return [
    task.trim(),
    buildImplementationWorkflowSystemPrompt({ ...options, audience: "specialist" }),
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Rewrite one implementation `sessions_spawn` call into the required isolated
 * child context and attach the enforced workflow contract.
 * @param params - original sessions_spawn parameters
 * @param options - issue, branch, and specialist identity
 * @returns safe spawn parameters for an implementation specialist
 */
export function enforceImplementationSpawnParams(
  params: Record<string, unknown>,
  options: Omit<ImplementationContractOptions, "audience">,
): Record<string, unknown> {
  const task = typeof params.task === "string" ? params.task : "";
  return {
    ...params,
    context: "isolated",
    task: appendImplementationChildContract(task, options),
  };
}

/**
 * Identify the stable Apex implementation session for one ticket. Review and
 * conversational sessions may also spawn specialists, but must not receive the
 * implementation commit contract.
 * @param sessionKey - requester session key reported by OpenClaw
 * @param identifier - Linear issue identifier bound to the requester
 * @returns true only for the ticket's implementation-lead session
 */
export function isImplementationLeadSession(
  sessionKey: string | undefined,
  identifier: string,
): boolean {
  return Boolean(sessionKey?.includes(`linear-impl-${identifier}`));
}
