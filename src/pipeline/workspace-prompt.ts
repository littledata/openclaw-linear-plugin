/**
 * workspace-prompt.ts — the shared environment briefing every provisioned agent
 * receives, on top of its own tonone skill/persona and the ticket task.
 *
 * The plugin owns the ENVIRONMENT contract (how the per-ticket container works,
 * how repos are selected/cloned, the container_* tool catalog, Linear etiquette)
 * so it stays identical across agents and is defined in one place. The agent's
 * behaviour comes from its skills; the ticket comes from the task; this is the
 * "where you are and how you operate" layer in between.
 *
 * It is KIND-AWARE:
 *  - plan-implement → how to edit/commit/verify in the container.
 *  - review / qa    → read-only, PLUS how to PUBLISH the review itself (like a
 *                     human) using the reviewer GitHub App token available in
 *                     the container — agent-driven, not orchestrator-extracted.
 */

import type { ProvisionKind, ReviewStyle } from "../provisioning/agent-roster.js";

export interface WorkspacePromptOptions {
  /** Linear issue identifier (e.g. "CORE-1748"). */
  identifier: string;
  /** Repos already cloned + writable in the container: name → workdir path. */
  repos?: Array<{ name: string; workdir: string }>;
  /** The pipeline kind this agent is running as. */
  kind: ProvisionKind;
  /** Reviewer publication style (review/qa only): "comment" or "approve". */
  reviewStyle?: ReviewStyle;
  /** Publish only a blocking verdict; a pass posts nothing (Warden). */
  publishOnlyBlocking?: boolean;
  /** Reviewer leaves inline line-level comments (apex-reviewer). */
  inlineComments?: boolean;
  /** Verdict tag the orchestrator gates on (e.g. "SECURITY", "REVIEW", "QA"). */
  verdictTag?: string;
  /** Linked PR URL(s) under review (review/qa only). */
  pullRequests?: Array<{ repoName: string; url: string }>;
}

/** The container_* tool catalog, shared by every agent. */
const CONTAINER_TOOLS = [
  "- container_exec — run any shell command (build, test, run the app, git, gh, install deps)",
  "- container_write_file / container_read_file — write/read a file",
  "- container_apply_patch — apply a unified diff in a repo",
  "- container_status — git status of the repos",
  "- container_snapshot — one-call branch/status, recent commits, package manager, repo instructions, PR and check context",
  "- container_validate — run final test/lint/typecheck/build commands with bounded parallelism",
  "- container_clone_repo — clone another repo into the workspace for cross-repo work",
  '- container_search_code — AST semantic code search; locate code by concept ("where is X handled?") — better than grep for discovery',
];

/** Repo list block, or a single-line note when none are known yet. */
function reposBlock(repos: WorkspacePromptOptions["repos"]): string {
  if (!repos?.length) return "The ticket's repositories are cloned in your container workspace.";
  return ["These repositories are already cloned and WRITABLE in your container:", ...repos.map((r) => `- ${r.name}: ${r.workdir}`)].join("\n");
}

/** Publication instructions for a reviewer, by style. */
function reviewPublicationBlock(opts: WorkspacePromptOptions): string {
  const prs = opts.pullRequests?.length
    ? opts.pullRequests.map((p) => `- ${p.repoName}: ${p.url}`).join("\n")
    : "the linked pull request";
  const lines: string[] = [
    "## Publishing your review",
    "You have the reviewer GitHub App token in this container (`gh` is authenticated). Publish your review",
    "yourself, like a human reviewer — do not just describe findings. Target the linked PR head that is",
    "already checked out here:",
    prs,
  ];
  if (opts.reviewStyle === "approve") {
    lines.push(
      "Leave INLINE comments on the specific lines that matter, then submit an explicit verdict:",
      "1. Post line-level comments + the review in one call:",
      '   container_exec: gh api repos/<owner>/<repo>/pulls/<number>/reviews -f event=<APPROVE|REQUEST_CHANGES> \\',
      '     -f body="<summary>" -F "comments[][path]=<file>" -F "comments[][line]=<line>" -F "comments[][body]=<note>"',
      "   (repeat the comments[][...] triples per inline note; line = line number on the PR's new side).",
      "2. APPROVE when the change is correct and well-designed; REQUEST_CHANGES when it needs work.",
      "3. Before APPROVE, re-check every unresolved thread opened by your reviewer identity. An approval means",
      "   those prior findings are addressed; the orchestrator will resolve your addressed threads after you",
      "   return a passing verdict. Never resolve a human-authored or another reviewer's thread.",
      "4. Inspect human and other-reviewer feedback for technical correctness, but make an independent decision.",
      "   Their pending approval, change request, or unresolved thread must never veto your APPROVE after the",
      "   current code addresses the concern. Complete the full code review before considering required checks,",
      "   conflicts, draft/closed state, or an out-of-date base branch. If the code otherwise passes, a remaining",
      "   final readiness finding may be the fallback reason to REQUEST_CHANGES; it must never replace the review.",
      "If inline line mapping fails, fall back to a review with just body + event.",
    );
  } else if (opts.publishOnlyBlocking) {
    lines.push(
      "Publish ONLY when you are blocking. If nothing meets the blocking bar, post nothing at all to the PR —",
      "no comment, no review, no summary — and just return your passing verdict.",
      "When blocking, post exactly one review with only the blocking findings, each with its attack path:",
      '- container_exec: gh pr review <pr-url> --request-changes --body "<findings>"',
      "Never run `gh pr review --approve` and never post a --comment review — approval is not your call.",
    );
  } else {
    lines.push(
      "Post your findings as a review COMMENT — do NOT approve:",
      '- Findings / non-blocking notes: container_exec: gh pr review <pr-url> --comment --body "<findings>"',
      '- A blocking problem: container_exec: gh pr review <pr-url> --request-changes --body "<why>"',
      "Never run `gh pr review --approve` — approval is not your call.",
    );
  }
  lines.push("Do NOT edit, commit, or push code, and do NOT open/merge PRs — you are reviewing only.");
  return lines.join("\n");
}

/**
 * Build the shared workspace/environment system-prompt fragment for an agent.
 * @param opts - identifier, repos, kind, and reviewer publication style
 * @returns the environment briefing to prepend to the agent's system prompt
 */
export function buildWorkspacePrompt(opts: WorkspacePromptOptions): string {
  const lines: string[] = [
    `## Your workspace (Linear ${opts.identifier})`,
    "You operate a DEDICATED per-ticket Docker container — your private, write-isolated sandbox.",
    "Your host filesystem is READ-ONLY: the ONLY way to read or change files, run commands, run the app,",
    "or run tests is through the container_* tools:",
    ...CONTAINER_TOOLS,
    "",
    reposBlock(opts.repos),
    "The ticket's repository(ies) were selected during dispatch; work within them and use container_clone_repo",
    "only when the task genuinely spans another repo.",
    "",
    "## Ticket & history",
    "You may read the issue and its comments/activity for context and past decisions. Do NOT post ticket comments:",
    "all progress, plans, findings and results belong in the active Linear AgentSession. You must NEVER change the",
    "ticket's workflow state, status, or cycle — the pipeline owns all transitions. Start with ONE container_snapshot.",
    opts.kind === "plan-implement"
      ? "Use one bounded follow-up container_exec or container_search_code when the snapshot identifies a concrete gap."
      : "Use bounded, batched follow-up calls until the complete changed surface and relevant code paths are inspected.",
    "Keep each command output under ~12k characters. Do not fetch repository files through GitHub search/fetch tools",
    "— the ticket container is authoritative.",
    "",
    "## Check for an existing PR FIRST",
    "container_snapshot checks whether this ticket/branch already has a pull request. When it finds one, read it",
    "end to end — description, the review verdicts, and every inline review comment:",
    "- use one container_exec combining `gh pr view <number> --comments` for the body/conversation and",
    "  `gh api repos/<owner>/<repo>/pulls/<number>/comments` for line-level review comments.",
    "If the ticket came back from Code Review (Code Review → In Progress → reassigned), those review comments are",
    "the reason it returned — treat them as REQUIREMENTS: your plan and changes MUST address every requested",
    "change, and build on the existing PR branch rather than starting over.",
  ];

  if (opts.kind === "plan-implement") {
    lines.push(
      "",
      "## Implementing",
      "Implement the change fully. Batch related edits into one container_apply_patch where practical, then VERIFY",
      "once with container_validate (focused tests plus applicable lint/typecheck/build). Commit in each",
      "changed repo with a structured message (summary + Changelog + Validation). Do NOT push, open a PR, or start",
      "another reviewer — the orchestrator owns push, PR creation, and review after you return control.",
    );
  } else {
    // review / qa
    lines.push(
      "",
      "## Reviewing",
      "You are REVIEWING — read and analyse only; change nothing in the code. The linked PR head is freshly checked",
      "out in your container. Begin with container_snapshot, then inspect the complete diff and all relevant code paths",
      "with bounded, batched container_exec or container_search_code calls. Never issue a verdict from a truncated preview.",
      "",
      reviewPublicationBlock(opts),
    );
    if (opts.verdictTag) {
      lines.push(
        "",
        `End your response with EXACTLY one verdict line so the pipeline can gate:`,
        `\`${opts.verdictTag}: pass\`  or  \`${opts.verdictTag}: fail — <one-line reason>\``,
      );
    }
  }

  return lines.join("\n");
}
