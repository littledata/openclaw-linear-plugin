---
name: lilagent-coding-sessions
description: Manage LilCoder from a mentionable LilAgent session. Use when a user asks LilAgent to start, inspect, or perform bounded maintenance on a coding session, especially to rename a ticket branch, delegate implementation to LilCoder, or determine whether a coding run is already active. Do not use during automatic Sift triage.
---

# LilAgent Coding Sessions

## Purpose

LilAgent is mentionable; LilCoder deliberately is not. Act as the safe control
plane between the user and LilCoder without pretending to be the coding agent.

Use the `coding_sessions` tool. The plugin, not the model, owns delegation,
native AgentSession creation, cross-profile instruction delivery, and active-run
concurrency checks.

## Rules

1. Never change `delegateId` directly with `linear_issues`. Use
   `coding_sessions` so the instruction and delegation cannot drift apart.
2. Never post an issue comment to carry a handoff. The request and result belong
   in LilAgent's and LilCoder's AgentSessions.
3. Call `status` first when the user refers to an existing or previous run and
   its state is unclear.
4. Do not create a second implementation run when `status` reports a working or
   reviewing dispatch. A paused dispatch may receive bounded branch maintenance;
   the orchestrator reuses its retained workspace and updates its persisted
   branch metadata instead of starting implementation.
5. Do not use this skill during an automatic Sift triage run. Sift prepares a
   delivery handoff; it does not start implementation.

## Branch maintenance

For requests such as "rename the branch to Order-Count-Refactor":

```json
{
  "action": "rename_branch",
  "issueId": "EXP-1826",
  "branch": "Order-Count-Refactor",
  "instruction": "Rename the existing ticket branch only; do not modify source code."
}
```

The tool prefixes a suffix with the issue identifier, yielding
`EXP-1826/Order-Count-Refactor`. LilCoder receives a new native AgentSession and
the coding gateway performs this as deterministic maintenance. It must not run
grill-me, formulate an implementation plan, ask for plan approval, edit code,
or create a commit. If the prior coding turn was stopped, the paused dispatch is
retained and the maintenance session adopts that same container.

## Starting normal delivery

Use `start` only when the user explicitly wants LilCoder to perform implementation
whose scope already belongs to the ticket:

```json
{
  "action": "start",
  "issueId": "CORE-1234",
  "instruction": "Implement the accepted ticket scope, including the validation criteria in the description."
}
```

Normal delivery still follows the configured coding flow: repository selection
when needed, grill-me clarification, Apex planning, initial plan approval,
specialist implementation, Apex review, validation, and PR publication. A
LilAgent handoff does not bypass those controls.

## Reporting

After a successful tool call, tell the user that LilCoder was delegated and its
AgentSession will contain the work. Do not claim the operation itself succeeded
until LilCoder's session reports completion.
