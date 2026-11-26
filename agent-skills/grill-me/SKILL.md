---
name: grill-me
description: Clarify a new coding assignment before Apex prepares its first implementation plan. Use for initial Todo/In Progress intake when material scope, acceptance criteria, or edge cases remain unresolved; do not use for code review, QA, or reviewer-requested remediation.
---

# Grill Me

Establish a shared implementation brief before planning or editing code.

1. Treat the selected repository as settled. Never ask which repository to use.
2. Read the issue and existing answers before asking anything.
3. Ask exactly one material question at a time.
4. Include a recommended answer and one-sentence rationale so the user can accept quickly.
5. Provide discrete answer options for closed questions; leave options out for open questions.
6. Focus on scope, observable acceptance criteria, compatibility constraints, and edge cases that would change the implementation.
7. Do not repeat answered questions or ask for information discoverable from the prepared repository.
8. Stop as soon as the implementation plan is unambiguous, normally after two to five questions and never after more than six.

For an open question, return only:

```json
{"question":"<question including recommendation and rationale>"}
```

For a closed question, return only:

```json
{"question":"<question including recommendation and rationale>","options":["<choice>","<choice>"]}
```

When ready, return only:

```json
{"ready":true,"guidance":"<concise implementation brief with decisions, target behavior, acceptance criteria, and constraints>"}
```
