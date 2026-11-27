# OpenClaw Linear Agent

[![npm](https://img.shields.io/npm/v/@calltelemetry/openclaw-linear)](https://www.npmjs.com/package/@calltelemetry/openclaw-linear)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.16-339933)](https://nodejs.org/)

OpenClaw plugin for running assignable AI agents from Linear. It connects Linear AgentSessions to OpenClaw, prepares isolated repository workspaces, orchestrates coding/review/QA specialists, streams visible activity back to Linear, and can move or delegate the ticket when a configured workflow phase finishes.

Delivery uses an Apex-led state-plan workflow whose phases are selected from
the ticket's current Linear state.

It also supports a separate **Sift triage profile** for evidence-backed ticket investigation and state-based transfer between Linear app users.

> Linear's Agent APIs are a Developer Preview. AgentSession event shapes and activity features may change. Keep the plugin and its tests pinned when upgrading OpenClaw or Linear integrations.

## What works today

| Capability | Status | Configuration |
|---|---:|---|
| Per-profile assignable/mentionable Linear app | Supported | `linearOAuthScopes` |
| Native Linear AgentSessions and activity stream | Supported | Automatic after delegation |
| Same-session follow-ups and stop | Supported | `enableCodexHarnessSteering` |
| Apex planning, plan approval, and prior-plan reuse | Supported | `planApprovalGate`, `agentPlans` |
| Specialist delegation with child AgentSessions | Supported | State-plan + provisioned roster |
| Coding, self-review, PR publication, code review, QA | Supported | `statePlans` |
| Persistent per-ticket Docker workspaces | Supported | `workerImage`, repository settings |
| Live GitHub App repository catalog | Supported | `repositorySource: "github-app"` |
| Separate coding and reviewer GitHub identities | Supported | `githubApps.coding`, `githubApps.reviewer` |
| Multi-repository tickets | Supported | issue markers, labels, team mappings, or selection |
| Sift evidence triage | Supported | `triage` capability |
| State-based hand-off between app users | Supported | `delegateRouting` |
| Legacy issue-create triage and project planning | Supported | Compatibility workflows; see below |
| Configurable prompts, models, backends, limits, and notifications | Supported | See the reference below |
| QA beyond the built-in Proof gate | Extensible | Configure a custom state plan/agent |

## Architecture

```text
Linear
  delegation / AgentSession created / prompted / stop
                    │
                    ▼
            OpenClaw gateway profile
                    │
          ┌─────────┴─────────┐
          │                   │
       Sift triage       delivery pipeline
                              │
                       Apex orchestrator
                              │
             ┌────────────────┼────────────────┐
             ▼                ▼                ▼
       implementers      self/reviewers       QA
       Spine, Relay,     Apex Reviewer,       Proof
       Flux, Prism,      Warden
       Forge
             │                │                │
             └──────── persistent ticket container ────────┐
                                                           │
                               short-lived GitHub App tokens
                                                           │
                                               GitHub repositories / PRs
```

The gateway owns credentials, routing, AgentSessions, activity projection, and Docker lifecycle. A ticket container owns the writable Git workspaces. GitHub App private keys remain on the gateway; only short-lived installation tokens are passed to the trusted Git or `gh` process that needs them.

## Delivery workflow

### 1. Delegation starts or resumes work

Delegate a Linear issue to the app. Linear creates an AgentSession and emits an agent-session webhook. The plugin acknowledges the session immediately with a thought activity, hydrates the issue and repository context, and starts the pipeline asynchronously.

Each new Linear AgentSession is a new top-level run. Earlier sessions are read as ticket history. A stopped or completed session can be replied to again; the plugin resumes its associated ticket workspace and context instead of discarding the existing repository state.

### 2. The ticket state selects a plan

The current Linear workflow state selects a plan. The built-in defaults are:

| Current state | Phases | Success | Gated failure |
|---|---|---|---|
| Todo / In Progress / another started state | Apex plans and delegates implementation, then self-reviews | Code Review | In Progress |
| Code Review / another review state | Warden security gate (posts only exploitable findings), then Apex Reviewer; Apex Reviewer is skipped when Warden blocks | Stay in Code Review for human review | Stay in Code Review; moving it back to In Progress is manual |
| QA / Testing | Proof | Done | Code Review |
| Done / Canceled | No plan | — | — |

Exact state-name entries in `statePlans` override these defaults. State transitions and delegate release are configurable independently.

### 3. Apex plans and asks for approval

For an implementation phase, Apex:

1. checks earlier AgentSessions for a usable structured plan;
2. offers to reuse that plan before doing another code scan;
3. formulates or revises the plan when needed;
4. publishes a native Linear plan checklist;
5. asks for approval when `planApprovalGate` is enabled;
6. delegates each assignment to the appropriate specialist;
7. reviews and validates their combined work;
8. generates categorized, unchecked `## QA Instructions` at the end of the ticket body and verifies the write before moving to Code Review.

The parent checklist makes the orchestration visible: **Formulate plan**, **Wait for _specialist_ — _task_**, specialist steps, and **Apex reviews specialist work**.

### 4. Specialists get their own AgentSessions

Every native specialist spawned by Apex gets a child Linear AgentSession on the same issue. The child session has its own checklist, visible assistant commentary, and formatted tool calls. Its terminal result is returned to Apex while the parent session retains the high-level orchestration status.

The default provisioned roster is:

| Agent | Purpose | Default backend |
|---|---|---|
| Sift | Evidence-backed triage; does not implement | Embedded |
| Apex | Engineering lead, planner, implementation orchestrator, self-review | Embedded |
| Apex Reviewer | Lead code review | Embedded/review container |
| Spine | Backend and architecture implementation | Codex |
| Relay | CI/CD, containers, and release work | Codex |
| Flux | Data pipelines, schemas, and migrations | Codex |
| Prism | Frontend, components, state, and styling | Codex |
| Forge | Infrastructure and delivery work | Codex |
| Warden | Security review gate | Embedded/review container |
| Proof | QA gate | Embedded/review container |

`helm` and `lumen` product roles exist in the role registry and may be used in custom state plans, but are not part of the default provisioning roster.

### 5. Commit, self-review, and PR publication

Implementers work in the same ticket container. Coding work must finish as explicit commits with a clean tree. Apex reviews the resulting local commit(s), can create a separate remediation commit, validates the result, and the orchestrator pushes the branch and creates or finds the PR.

Review phases inspect the prepared local checkout instead of repeatedly downloading individual files from GitHub. The reviewer GitHub App has read-only contents access and can write PR reviews/checks; the coding App owns branch pushes and PR creation.

### 6. Transition and release

On a terminal verdict, the state plan can move the ticket to `onSuccess` or `onFailure`, and can release the delegate. The built-in Code Review plan intentionally has `onSuccess: null`: Apex Reviewer publishes one comprehensive verdict, but the ticket remains in Code Review until a human advances it. Set `unassignSelfOnFinish: false` to retain delegation across human-driven transitions when you want the next state's webhook to continue automatically. Configured plans may still add narrow review roles when a repository genuinely needs them.

## AgentSession interaction

### Follow-up steering

When `enableCodexHarnessSteering` is enabled, a prompted event during an active Codex harness run is routed to the same OpenClaw/Codex session with `/steer`. It is not started as an unrelated thread.

- Messages may appear queued briefly: OpenClaw batches steering over its quiet window.
- Steering cannot interrupt a tool call already in progress.
- Review and manual-compaction turns may reject same-turn steering; the plugin keeps the message and applies it after the turn finishes.
- If there is no active injectable run, OpenClaw falls back to a normal turn on the same bound session.

This option deliberately enables the Codex harness. It is off by default because it changes the runtime used by an otherwise embedded agent.

### Stop

Linear sends stop as a prompted event with `agentActivity.signal === "stop"`. The plugin checks the signal before interpreting text and maps it to `/codex stop`, never to a steer. It completes the visible AgentSession while retaining the persistent ticket container so a later reply can resume the work.

### Questions and elicitation

Codex `request_user_input` is projected as a Linear elicitation. The next queued user message answers that request instead of being injected as steering context. Plan approval and prior-plan reuse also use Linear elicitations with selectable responses where the Developer Preview API supports them.

### Visible reasoning and progress

The plugin can surface concise model-provided reasoning summaries and progress commentary. It does not expose private chain-of-thought.

- `reasoningLevel: "stream"` (default) streams available reasoning summaries as thoughts.
- `reasoningLevel: "on"` enables reasoning summaries without requiring the streaming presentation.
- `reasoningLevel: "off"` hides them.
- `linearProgressThoughts: true` asks embedded agents to narrate objectives, decisions, and findings before tool work.

Tool calls are emitted as Linear actions. Known container calls are presented as friendly cards such as **Shell** and **Search Code**; other tool identifiers are converted from snake/camel case to Title Case.

## Triage and profile hand-off

Sift is the bundled Littledata triage agent. It investigates the ticket, collects evidence, identifies likely ownership/repositories, records uncertainty, and proposes next steps. It is intentionally not an implementation agent.

Linear Asks can attach Triage Intelligence, customer requests, Intercom sources,
and Slack synchronization after issue creation. Sift waits for the configured
`triage.contextSettleMs`, starts from the enriched issue snapshot, and accepts
`Attachment`, `CustomerNeed`, and `Issue.update` refreshes while its run is
active. An attached Intercom conversation is read through the shared Intercom
MCP when it can affect the result. Sift omits a per-agent skill allowlist, so it
inherits the same installed skills and global MCP servers as the main agent.
Trusted host runtime stays available for shell-backed read-only diagnostics,
while direct file mutation, coding CLIs, messaging, and automation remain denied.

The same live-refresh behavior applies to conversational AgentSessions. While a
conversation turn is unfinished, `Issue.update`, `Attachment`, and
`CustomerNeed` events re-read the issue and steer the active session with a
bounded current snapshot. Identical snapshots are deduplicated, and updates are
not injected after the AgentSession turn has finished.

When `triage.mirrorToSyncedSlackThread` is `true`, a successful result is also
created with Linear's `createOnSyncedSlackThread` flag. Linear then performs the
bidirectional Slack delivery through the existing Asks thread; the plugin does
not need a Slack token and safely logs a no-sync outcome for ordinary tickets.

A complete delivery deployment uses three Linear apps/OpenClaw profiles:

- a triage profile (for example LilAgent) with `triage.enabled: true` and coding disabled;
- a delivery profile (LilCoder) with coding enabled and triage disabled;
- a review profile (LilReviewer) with coding enabled, conversation and triage disabled, and a dedicated Linear OAuth app plus the reviewer GitHub App credentials.

`delegateRouting` makes incorrect delegation self-correcting. Owners listed in `manualOwners` are the exception: a profile never hands work to them, it releases its own delegation and a person delegates the next agent. Routing is idempotent and conservative: a profile transfers only an issue currently delegated to its own configured Linear app user. Human- and peer-delegated issues are left untouched. An un-delegated issue may be claimed only when the profile explicitly lists its current state in `selfDelegateStates` and `stateOwners` maps that state back to the profile's `selfOwner`.

Example shared routing policy:

```jsonc
{
  "enabled": true,
  "owners": {
    "triage": "LINEAR_APP_USER_ID_FOR_LILAGENT",
    "delivery": "LINEAR_APP_USER_ID_FOR_LILCODER",
    "review": "LINEAR_APP_USER_ID_FOR_LILREVIEWER"
  },
  "stateOwners": {
    "Triage": "triage",
    "Backlog": "delivery",
    "Todo": "delivery",
    "In Progress": "delivery",
    "In Code Review": "review",
    "QA": "delivery"
  },
  "selfDelegateStates": ["Triage"]
}
```

Put the same `owners` and `stateOwners` on all three profiles, with
`selfOwner` set to `triage`, `delivery`, and `review` respectively. Configure
`selfDelegateStates` only on LilAgent when it should automatically claim
un-delegated triage work. Linear creates the new app-specific AgentSession after
each delegation transfer; the plugin does not synthesize a disconnected
session.

This makes the code-review loop deterministic:

1. LilCoder completes implementation and moves the issue to `In Code Review`.
2. State ownership transfers delegation to LilReviewer, whose native
   AgentSession runs the configured Code Review state plan.
3. A passing review leaves the issue in `In Code Review`, delegated to
   LilReviewer for human review.
4. Requested changes move the issue to `In Progress`; state ownership transfers
   it back to LilCoder, whose new AgentSession runs review remediation against
   the existing PR.
5. When remediation returns to `In Code Review`, the cycle repeats under a
   fresh LilReviewer AgentSession.

Each profile must use its own OAuth client, callback endpoint, auth profile,
gateway port, and `dispatchStatePath`. LilReviewer should request
`read,write,app:assignable` and may omit `app:mentionable` and `customer:read`:
review starts through state delegation and does not need company/customer data.
Enable `AgentSessionEvent`, `AppUserNotification`, `Issue`, `Comment`, and
`OAuthAuthorization` webhooks for all three apps. `AgentSessionEvent.created`
is the sole work trigger; `AppUserNotification.issueAssignedToYou` reconciles a
missing native session after app-to-app delegation. Add `PermissionChange`
while operating the apps if you want authorization changes surfaced
immediately.

### Mentionable LilAgent and LilCoder with enforced responsibility boundaries

Both apps can be mentionable while retaining different access boundaries.
LilAgent owns company/customer/support/triage context; LilCoder owns repository,
PR, build, and developer knowledge. The webhook classifies a direct mention
before either agent runs:

- company/customer/Intercom/Slack/operational work is handled by LilAgent;
- read-only code/repository/PR/build questions are handled by LilCoder;
- implementation requests enter LilCoder's normal Apex plan/approval pipeline;
- greetings and ambiguous conversation stay with the app explicitly mentioned.

Cross-boundary prompts are written to a shared owner-only mailbox and the issue
is delegated to the peer app so Linear creates a separate native AgentSession.
State-owner routing pauses while that one-shot handoff is pending, preventing it
from immediately reversing the explicit redirect.

```jsonc
// LilAgent profile
"conversational": {
  "enabled": true,
  "agentId": "main",
  "role": "company",
  "redirectOwners": { "company": "triage", "development": "delivery" },
  "handoffPath": "/root/.openclaw/linear-profile-session-handoffs.json",
  "systemPromptPath": "/root/.openclaw/extensions/openclaw-linear/agent-prompts/lilagent.md"
}

// LilCoder profile
"conversational": {
  "enabled": true,
  "agentId": "main",
  "role": "development",
  "redirectOwners": { "company": "triage", "development": "delivery" },
  "handoffPath": "/root/.openclaw/linear-profile-session-handoffs.json",
  "systemPromptPath": "/root/.openclaw-coding/extensions/openclaw-linear/agent-prompts/lilcoder.md",
  "extraToolsDeny": ["container_exec", "container_write_file", "container_apply_patch"]
}
```

Development conversations additionally run through the embedded agent's
read-only policy; the deny list is defense in depth. LilCoder should not install
company MCP integrations. The shipped Markdown prompts in `agent-prompts/`
reinforce each identity, but the webhook routing and tool policy—not prompt
compliance—enforce the boundary.

Keep `codingSessionManagement` enabled on LilAgent for explicit coding-session
operations such as `@LilAgent rename the EXP-1826 branch to
Order-Count-Refactor`.

```jsonc
// LilAgent profile
"codingSessionManagement": {
  "enabled": true,
  "owner": "delivery"
}
```

The `coding_sessions` tool writes a bounded instruction to a shared, owner-only
mailbox and delegates the issue to the app user at
`delegateRouting.owners.delivery`. Linear creates LilCoder's native
AgentSession, and the coding profile consumes the instruction exactly once.
Both profiles use `~/.openclaw/linear-coding-session-handoffs.json` by default;
when `handoffPath` is overridden, configure the same host path on both profiles.

Supported actions are:

- `status`: inspect an active dispatch or pending handoff without mutation;
- `start`: start the normal delivery pipeline with the explicit instruction;
- `rename_branch`: rename the retained local/GitHub ticket branch as bounded
  maintenance, preserving an existing PR and synchronizing the container
  registry, manifest, and paused dispatch metadata while skipping grill-me,
  planning, approval, source edits, and commits.

The tool rejects working/reviewing-run races and refuses to replace a human or
unrelated agent delegation. A paused dispatch may be adopted for branch
maintenance. If the issue is already idly delegated to LilCoder, it safely
cycles that delegate to force Linear to create a fresh native AgentSession.

### Requesting a LilReviewer review

With `reviewRequests.enabled`, LilAgent and LilCoder get a `review_requests`
tool. It works from any channel the agent runs in, including Slack, and does
not need a Linear session:

- `start` with only a PR URL queues a review with no Linear ticket. LilReviewer
  (`reviewRequests.consume: true`) picks it up within `pollMs`, prepares a
  container under a `PR-<repo>-<number>` key, and runs the Code Review roles
  (Warden security gate, then Apex Reviewer; Apex Reviewer is skipped when
  Warden blocks). Reviewers publish their verdict on the PR. This path never
  calls Linear. A failure to run is recorded as `failed`; no verdict is posted.
- `start` with an issue id delegates the issue to the review owner and records
  a hand-off. LilReviewer then runs the Code Review plan in that issue's
  AgentSession whatever its workflow state, using the PR URL if one was given
  and the issue's linked PRs otherwise. While the request is pending or running,
  state-owner routing on every profile leaves the delegate alone.
- `status` returns a request by id, or the latest one for a PR or issue.

With `reviewRequests.mentions: true`, LilReviewer answers @mentions in Linear.
A mention runs a review of that issue in the mention's session (a PR URL in the
comment overrides the linked PRs). A mention that is only a question about an
earlier review ("why did you request changes?") gets a short read-only answer
instead. A mention while a review is running is refused.

All three profiles must resolve `reviewRequests.mailboxPath` to the same file.

## Additional workflows

Alongside state-plan delivery, the plugin provides these Linear automation surfaces:

- **Issue-create triage** can create an AgentSession, estimate a newly created issue, add labels, and set priority when `triage.enabled` is `true`. This is the older automatic triage path and is distinct from delegated Sift investigation.
- **Conversational comment routing** classifies requests, answers questions, supports named aliases from `agent-profiles.json`, and can dispatch or block implementation according to issue state.
- **Project planning** interviews the user, creates/links issues, audits the plan across models, and dispatches the dependency graph.
- **Issue closure** can generate a closure summary and transition an issue when requested through the conversational workflow.

The legacy `Issue.create` auto-triage handler is capability-gated by
`triage.enabled`; delivery and review profiles ignore organization-wide issue
creation webhooks when triage is disabled.

## Repository and Docker model

### Recommended: live GitHub App catalog

Set `repositorySource: "github-app"`. The plugin lists repositories installed for the coding App, caches that catalog, and overlays any per-repository metadata in `repos`. Host checkouts are not required.

When a ticket container starts:

1. the requested repository is cloned into `/work/<repo>`;
2. if the ticket branch exists remotely, it is checked out and fast-forwarded;
3. otherwise a new branch is created from the repository's default branch;
4. a stable base ref is recorded for diffs and commit validation;
5. additional repositories can be cloned into the same container on demand.

The container persists across stop/resume. The default implementation TTL is 24 hours. Container resource/TTL overrides exist internally but are not currently part of the strict public config schema and therefore should not be added to plugin config.

### Legacy: local repository mirrors

`repositorySource: "local"` retains the original repository-discovery model. `repos` entries must point at local Git repositories, and the ticket container receives the repository root read-only before creating writable clones.

### How repositories are selected

Repository resolution uses this precedence:

1. issue body marker: `<!-- repos: repo-a,repo-b -->` or `[repos: repo-a,repo-b]`;
2. Linear labels named `repo:<name>`;
3. `teamMappings.<TEAM>.repos`;
4. configured default/base repository.

`repoSelectionMode` may ask the user to choose repositories:

- `off`: never ask;
- `ambiguous`: ask when none is specified and multiple are available;
- `always`: always ask.

Multi-repository tickets use one container and `/work` as the shared parent, so specialists can inspect and change all selected repositories in one run.

## Installation

### Requirements

- Node.js 22.16 or newer
- OpenClaw with plugin support
- Docker for container execution
- Codex CLI/authentication for Codex-backed roles or the Codex harness
- a Linear OAuth application with AgentSession events enabled
- two GitHub Apps for the recommended coding/reviewer separation

Install the package and restart the gateway:

```bash
openclaw plugins install @calltelemetry/openclaw-linear
openclaw gateway restart
```

For local development:

```bash
git clone https://github.com/calltelemetry/openclaw-linear-plugin.git
cd openclaw-linear-plugin
npm install
npm run build
openclaw plugins install --link .
```

Build the worker image before enabling container execution:

```bash
docker build -f docker/worker.Dockerfile -t openclaw-linear-worker:latest .
```

## Linear setup

1. Create a Linear OAuth app.
2. Enable the **agent session events** webhook category.
3. Add the public callback URL: `https://<gateway>/linear/oauth/callback`.
4. Add the public webhook URL: `https://<gateway>/linear/webhook`.
5. Configure the app credentials under the plugin.
6. Run the guided setup.

```bash
openclaw openclaw-linear setup
```

The default delegation-only profile requests:

```text
read,write,app:assignable
```

Scopes are configured per profile with `linearOAuthScopes`. Both cooperating
profiles need `app:mentionable`; keep LilCoder to the explicit Linear scopes
below and do not install the broader company MCP integrations on its profile:

```jsonc
// LilAgent
"linearOAuthScopes": ["read", "write", "app:assignable", "app:mentionable", "customer:read"]

// LilCoder
"linearOAuthScopes": ["read", "write", "app:assignable", "app:mentionable", "customer:read"]
```

`customer:read` is required for app actors to read Linear Customer and
CustomerNeed data. Changing the configured scopes requires authorizing that
Linear app again.

The webhook endpoint should be publicly reachable. Configure `webhookSigningSecret` (or `LINEAR_WEBHOOK_SIGNING_SECRET`) so incoming `Linear-Signature` HMACs are verified. Comma-separate secrets during rotation. Unsigned operation is supported for compatibility but logs a warning and is not recommended.

Useful setup commands:

```bash
openclaw openclaw-linear auth
openclaw openclaw-linear webhooks setup --url https://agent.example.com/linear/webhook
openclaw openclaw-linear doctor
```

The OAuth token is stored in the active profile's `auth-profiles.json`. Set `LINEAR_AUTH_PROFILES_PATH` when multiple OpenClaw profiles must keep separate Linear app identities.

## GitHub App setup

Configure two installed GitHub Apps:

- **coding**: contents write, pull requests write, Actions/checks/statuses read;
- **reviewer**: contents read, pull requests write, checks write, Actions/statuses read.

The plugin requests these minimum installation-token permissions at runtime. Ensure the Apps themselves have granted compatible permissions and are installed on the intended repositories.

Store each PEM on the gateway and restrict it to the owner:

```bash
chmod 600 /secure/path/lil-coding.pem /secure/path/lil-reviewer.pem
```

Then configure and verify:

```jsonc
{
  "repositorySource": "github-app",
  "githubOwner": "littledata",
  "githubApps": {
    "coding": {
      "appId": 123456,
      "installationId": 987654,
      "privateKeyPath": "/secure/path/lil-coding.pem"
    },
    "reviewer": {
      "appId": 123457,
      "installationId": 987655,
      "privateKeyPath": "/secure/path/lil-reviewer.pem"
    }
  }
}
```

```bash
openclaw openclaw-linear github-apps status
openclaw openclaw-linear github-apps migrate
```

Private keys never enter the ticket container. Installation tokens are repository-scoped, short-lived, cached in memory, refreshed before expiry, and redacted from command output.

## Agent provisioning

The plugin installs the Tonone specialist skills and registers the roster in OpenClaw. Sift is bundled with this package; the other default skills are fetched from the configured Tonone repository/ref. Sift inherits all skills installed for the profile and invokes `bug-report-investigation` after classifying a ticket as a probable or confirmed bug. Install that external skill in the profile workspace before provisioning Sift; external skills are referenced but are not copied by this plugin.

```bash
openclaw openclaw-linear agents list
openclaw openclaw-linear agents provision
openclaw openclaw-linear agents provision --overwrite
```

For reproducibility, pin `tononeRef` to a tag or commit rather than `main`. `provisionAgents` limits the installed roster. `agentOverrides` can patch `label`, `summary`, `skills`, and `subagents`; it is not an unrestricted agent definition format.

Provisioning also sets `agents.defaults.skipBootstrap`, removes generic
identity/persona/heartbeat/memory bootstrap files from coding workspaces, and
writes a small `AGENTS.md`/`TOOLS.md` capability contract. Ticket, role,
workflow, and repository context remain dynamically injected by this plugin.
Dreaming and active personal memory are intentionally not part of the coding
profile; durable context lives in Linear, the PR, and dispatch state.

## Recommended state-plan configuration

```jsonc
{
  "enabled": true,
  "workerImage": "openclaw-linear-worker:latest",
  "containerEnvAllowlist": ["NPM_TOKEN"],
  "repositorySource": "github-app",
  "codingLeadAgentId": "apex",
  "planApprovalGate": true,
  "agentPlans": true,
  "qaInstructions": true,
  "enableContainerTools": true,
  "linearProgressThoughts": true,
  "reasoningLevel": "stream",
  "moveTicketOnFinish": true,
  "unassignSelfOnFinish": true,
  "enableCodexHarnessSteering": true,
  "codexHarnessModel": "openai/gpt-5-codex",
  "branchTemplate": "agent/{identifier}-{slug}",
  "repoSelectionMode": "ambiguous",
  "githubApps": {
    "coding": {
      "appId": 123456,
      "installationId": 987654,
      "privateKeyPath": "/secure/path/lil-coding.pem"
    },
    "reviewer": {
      "appId": 123457,
      "installationId": 987655,
      "privateKeyPath": "/secure/path/lil-reviewer.pem"
    }
  }
}
```

`codexHarnessModel` must name a Codex-compatible provider/model available to the OpenClaw profile. Omit it to retain the selected agent model.

## Custom state plans

`statePlans` is keyed by the exact Linear workflow state name, matched case-insensitively. A plan contains:

- `title`: concise user-facing stage name used in AgentSession lifecycle messages;
- `remediationTitle`: optional title used when the stage repairs code-review findings;
- `phases`: ordered agents/phases;
- `onSuccess`: target after all phases pass;
- `onFailure`: target after a gated failure;
- `clearDelegate`: whether that plan normally releases the delegate.

Phase shorthand:

- `"plan-implement"` or `"apex"`: Apex-led implementation;
- another bare agent ID: a gated review phase (except product roles);
- a full object for explicit control.

Full phase object:

```jsonc
{
  "type": "plan-implement | review | product",
  "agentId": "warden",
  "kind": "plan-implement | review | qa",
  "gate": true
}
```

`role` is accepted as a legacy alias for `agentId` on review/product phases.

Transition targets accept a state name, a list of candidate names, or an object with names and a Linear state-type fallback:

```jsonc
{
  "statePlans": {
    "Development": {
      "title": "implementation",
      "remediationTitle": "code review remediation",
      "phases": [
        { "type": "plan-implement", "agentId": "apex" }
      ],
      "onSuccess": { "names": ["Peer Review", "Code Review"], "type": "started" },
      "onFailure": "Development",
      "clearDelegate": true
    },
    "Peer Review": {
      "title": "code review",
      "phases": [
        { "type": "review", "agentId": "apex-reviewer", "kind": "review", "gate": true }
      ],
      "onSuccess": ["QA", "Testing"],
      "onFailure": "Development"
    },
    "QA": {
      "title": "QA",
      "phases": [
        { "type": "review", "agentId": "proof", "kind": "qa", "gate": true }
      ],
      "onSuccess": { "names": ["Done"], "type": "completed" },
      "onFailure": "Peer Review"
    }
  }
}
```

Target resolution tries exact state names, then contains matches, then the configured state type. `moveTicketOnFinish: false` disables automatic state changes globally. `unassignSelfOnFinish` overrides per-plan `clearDelegate` behavior.

## Complete configuration reference

Configuration lives at `plugins.entries.openclaw-linear.config`. The plugin schema uses `additionalProperties: false`; unknown top-level keys are rejected. The tables below cover every public top-level key accepted today.

### Core and Linear

| Key | Default | Description |
|---|---|---|
| `enabled` | — | Enable/disable the plugin behavior. |
| `clientId` | env fallback | Linear OAuth client ID. |
| `clientSecret` | env fallback | Linear OAuth client secret. Sensitive. |
| `redirectUri` | gateway callback | Exact Linear OAuth callback URI. |
| `accessToken` | auth profile | Direct Linear access token override. Sensitive. |
| `defaultAgentId` | profile/default | Default OpenClaw agent used by legacy/general routing. |
| `webhookSigningSecret` | env fallback | Linear webhook HMAC secret; comma-separated rotation supported. |
| `delegationSessionGraceMs` | `3000` | Wait for Linear to create a native AgentSession before creating one via API. |
| `reasoningLevel` | `stream` | `off`, `on`, or `stream` reasoning-summary presentation. |
| `linearProgressThoughts` | `true` | Request concise visible progress commentary from embedded agents. |

Environment fallbacks: `LINEAR_CLIENT_ID`, `LINEAR_CLIENT_SECRET`, `LINEAR_REDIRECT_URI`, `LINEAR_WEBHOOK_SIGNING_SECRET`, `LINEAR_AUTH_PROFILES_PATH`, and `OPENCLAW_GATEWAY_PORT`.

### Pipeline and workflow

| Key | Default | Description |
|---|---|---|
| `statePlans` | built-ins | Exact Linear-state overrides; see above. |
| `maxReworkAttempts` | `2` | Maximum bounded implementation/review remediation failures before escalation. |
| `codingLeadAgentId` | `apex` | Lead agent for plan/implementation orchestration. |
| `planApprovalGate` | `true` | Pause after Apex planning until the user approves/revises. |
| `agentPlans` | `true` | Publish and update Linear's native AgentSession checklist. |
| `qaInstructions` | `true` | Generate, append, and verify categorized unchecked QA Instructions before an implementation can move to Code Review. |
| `moveTicketOnFinish` | `true` | Apply the state plan's success/failure transition. |
| `pullRequestSyncTimeoutMs` | `45000` | Wait this long for new GitHub PRs to appear as Linear issue attachments before a success transition. |
| `pullRequestSyncPollMs` | `750` | Polling interval for PR attachment synchronization. |
| `pullRequestSettleMs` | `5000` | Require attachments to remain visible this long before transitioning, so Linear's GitHub automation settles first. |
| `unassignSelfOnFinish` | `true` | Release the app delegate at terminal completion. |
| `orchestratorPublishesReviews` | `false` | Force the orchestrator to publish the review bundle even when embedded reviewers self-publish. |
| `grillMode` | `off` | Run a one-question-at-a-time requirements/repository interview before work. |

### Runtime, containers, and steering

| Key | Default | Description |
|---|---|---|
| `workerImage` | `openclaw-linear-worker:latest` | Docker image used for ticket containers. |
| `containerEnvAllowlist` | `[]` | Required gateway environment variable names passed by name to every agent `docker exec` (for example `NPM_TOKEN`). Values must live in the gateway service environment, not plugin config. |
| `workerBackend` | `embedded` | Implementation backend: embedded OpenClaw agent or direct container `codex`. Harness steering takes precedence when enabled. |
| `enableCodexHarnessSteering` | `false` | Use the Codex harness for same-run steering, native stop, deferred follow-ups, and elicitation. |
| `codexHarnessModel` | selected model | Optional Codex-compatible provider/model for harness turns. |
| `enableContainerTools` | `true` | Expose ticket `container_*` tools to embedded agents. |
| `inactivitySec` | `120` | Kill a CLI session after this many seconds without I/O. |
| `maxTotalSec` | `7200` | Maximum total agent-session runtime in seconds. |
| `toolTimeoutSec` | `600` | Maximum one-shot CLI tool runtime in seconds. |
| `enableTmux` | `true` | Wrap compatible CLI runs with tmux for steering. |

The public schema currently does not expose container TTL, memory, CPU, repo-root, or max-concurrency knobs even though internal code has defaults for some of them.

For secrets needed by repository tooling, put the values in an owner-only
systemd `EnvironmentFile` used by the coding gateway, then list only their names
in `containerEnvAllowlist`. The runner uses `docker exec -e NAME`, so values are
not persisted in the worker image or container configuration and are not added
to command arguments, prompts, manifests, or logs. A missing allowlisted value
fails the command explicitly instead of letting package installation fail with
an unrelated authentication error.

### GitHub and repository discovery

| Key | Default | Description |
|---|---|---|
| `repositorySource` | `local` | `local` mirrors or live `github-app` catalog/clones. |
| `githubApps` | — | Required `coding` and `reviewer` credential objects in GitHub App mode. |
| `githubOwner` | catalog-derived | Default organization for repo entries without an explicit owner. |
| `repositoryCatalogCacheSec` | `300` | GitHub installation repository-list cache time. |
| `repos` | `{}` | Repository metadata/overrides. String path or `{path,github,hostname,defaultBranch}`. |
| `teamMappings` | `{}` | Map Linear team keys to `repos`, `defaultAgent`, and injected `context`. |
| `repoSelectionMode` | `off` | `off`, `ambiguous`, or `always` interactive selection. |
| `branchTemplate` | `codex/{identifier}` | Branch template; placeholders: `{identifier}`, `{slug}`, `{title}`. |
| `codexBaseRepo` | `/home/claw/ai-workspace` | Legacy default repository/worktree base. |
| `worktreeBaseDir` | `~/.openclaw/worktrees` | Legacy persistent worktree directory. |

Each `githubApps.<role>` requires `appId`, `installationId`, and `privateKeyPath`.

### Agents, roles, models, and skills

| Key | Default | Description |
|---|---|---|
| `provisionAgents` | full roster | Agent IDs to install/register. |
| `agentOverrides` | `{}` | Per-agent patches for label, summary, source-installed skills, external skills, and subagents. |
| `autoRegisterAgents` | `true` | Add provisioned agents to `agents.list`. |
| `tononeRepo` | Tonone GitHub repo | Skill-stack Git URL. |
| `tononeRef` | `main` | Branch/tag/SHA to install; pin for reproducibility. |
| `tononeCacheDir` | `~/.openclaw/tonone-cache` | Checkout cache. |
| `skillsInstallDir` | active profile workspace | Destination for Tonone skills. |
| `skillsDir` | active profile workspace | Role-skill source used to inline guidance into direct Codex roles and as an embedded fallback. |
| `roleModels` | built-ins | Per-role provider/model overrides. |
| `roleBackends` | built-ins | Per-role `codex` or `embedded` overrides. |
| `codexModel` | Codex default | Model passed to direct `codex exec`. |
| `codexReasoningEffort` | Codex default | Reasoning effort passed to direct Codex runs. |
| `tierModels` | built-ins | Complexity tier (`small`, `medium`, `high`) provider/model overrides. |
| `tierAssessmentCacheMs` | `21600000` | Cache an unchanged ticket's complexity assessment for six hours; `0` disables it. |
| `codexBin` | PATH | Codex CLI path for tools/diagnostics. |
| `claudeBin` | PATH | Claude CLI path for tools/diagnostics. |
| `geminiBin` | PATH | Gemini CLI path for tools/diagnostics. |
| `claudeApiKey` | environment | Anthropic key passed to the Claude CLI backend. Sensitive. |

### Capabilities and multi-profile routing

| Key | Default | Description |
|---|---|---|
| `linearOAuthScopes` | `read,write,app:assignable` | Exact OAuth scopes for this profile. Add `app:mentionable` to each app that should accept direct mentions. |
| `coding` | enabled | `{enabled}` coding/delegation capability. |
| `conversational` | enabled | `{enabled,agentId,role,redirectOwners,handoffPath,systemPromptPath,extraToolsDeny,allowHostRuntime,commentReply}` AgentSession-conversation capability. `role` enables the enforced LilAgent/LilCoder boundary; development turns are read-only. |
| `triage` | disabled | `{enabled,agentId,contextSettleMs,mirrorToSyncedSlackThread,clearDelegateOnFinish}` delegated triage capability; agent defaults to `sift`, intake settling to 5 seconds, Slack mirroring to off, and delegate release after successful completion. |
| `delegateRouting` | disabled | `{enabled,selfOwner,owners,stateOwners,selfDelegateStates,manualOwners}` multi-profile state transfer and opt-in self-delegation policy. Owners in `manualOwners` (for example `delivery`) are never delegated automatically: a profile entering one of their states releases its own delegation instead. A typical policy uses `triage`, `delivery`, and `review` owners. |
| `codingSessionManagement` | disabled | `{enabled,owner,handoffPath}` LilAgent-to-LilCoder native session handoff. `owner` defaults to `delivery`; both profiles must share `handoffPath`. |
| `reviewRequests` | disabled | `{enabled,consume,mentions,mailboxPath,pollMs}` LilReviewer review requests. `enabled` registers the `review_requests` tool (LilAgent, LilCoder); `consume` runs requested reviews and `mentions` handles @LilReviewer (LilReviewer). Every profile must share `mailboxPath` (default `~/.openclaw/linear-review-requests.json`); `pollMs` defaults to 10000. |

If triage and coding are both enabled on one profile, triage-capable delegation routing takes precedence where its handler matches. Separate profiles are recommended for distinct Linear app identities.

`conversational.commentReply` is `false` in runtime unless explicitly set to `true`: a Linear `response` activity already produces the threaded response, so mirroring a second manual issue comment would duplicate it. Older schema description text reported the opposite default; runtime behavior is authoritative.

### Prompts, guidance, persistence, and retrospectives

| Key | Default | Description |
|---|---|---|
| `promptsPath` | packaged `prompts.yaml` | Override project-planner prompt templates. |
| `enableGuidance` | `true` | Inject Linear workspace/team guidance. |
| `teamGuidanceOverrides` | inherit | Team-ID to boolean guidance overrides. |
| `dispatchStatePath` | `~/.openclaw/linear-dispatch-state.json` | Delivery dispatch persistence. |
| `planningStatePath` | `~/.openclaw/linear-planning-state.json` | Planning persistence. |
| `enableRetro` | `true` | Run post-task retrospective analysis. |
| `retroDir` | shared coding state | Retrospective output directory. |

### Notifications

`notifications.targets` fans lifecycle notifications out to OpenClaw channels. Each target requires `channel` and `target`, with optional `accountId`.

```jsonc
{
  "notifications": {
    "targets": [
      { "channel": "slack", "target": "C012345" },
      { "channel": "telegram", "target": "-100123456" }
    ],
    "events": {
      "dispatch": true,
      "working": true,
      "auditing": true,
      "audit_pass": true,
      "audit_fail": true,
      "escalation": true,
      "stuck": true,
      "watchdog_kill": true
    },
    "richFormat": false
  }
}
```

All event toggles default to enabled; set an individual event to `false` to suppress it.

### Known configuration gaps

The implementation retains compatibility reads for several undeclared settings, but the public schema is strict and rejects them. They are **not configurable today** and are intentionally not included in the reference above:

- container TTL, memory, CPU, container base directory, repository root, and maximum concurrency;
- subagent wait timeout and webhook deduplication intervals;
- direct Claude/Gemini base-repository, model, and timeout overrides;
- classifier/implementer agent IDs and project-name overrides;
- a persistent `webhookUrl` plugin key.

Use `webhooks setup --url` for webhook provisioning. Adding any of the other controls requires exposing it in `openclaw.plugin.json`, defining its default and validation, and adding tests; an internal property read alone is not a supported contract.

## Prompt customization

Project-planner templates ship in `prompts.yaml`. Use the CLI to inspect or validate the resolved override:

```bash
openclaw openclaw-linear prompts path
openclaw openclaw-linear prompts show
openclaw openclaw-linear prompts validate
```

## Tool surface

The plugin can declare these tools. Optional coding CLI tools are registered
only when their executable is present on the gateway, so missing backends do
not consume agent context or invite guaranteed-failing calls:

- coding CLIs: `cli_codex`, `cli_claude`, `cli_gemini`;
- Linear/query/control: `linear_issues`, `steer_agent`, `capture_agent_output`, `abort_agent`;
- planning: `plan_create_issue`, `plan_link_issues`, `plan_get_project`, `plan_update_issue`, `plan_audit`;
- dispatch history: `dispatch_history`;
- ticket container: `container_snapshot`, `container_exec`, `container_write_file`, `container_read_file`, `container_apply_patch`, `container_validate`, `container_status`, `container_clone_repo`, `container_search_code`.

Review phases apply a read-only policy to repository contents while retaining the tools needed to inspect the prepared checkout and publish review results. Coding roles receive writable container tools.

## CLI reference

```text
openclaw openclaw-linear auth
openclaw openclaw-linear status
openclaw openclaw-linear setup

openclaw openclaw-linear github-apps status
openclaw openclaw-linear github-apps migrate

openclaw openclaw-linear agents list
openclaw openclaw-linear agents provision [--overwrite]

openclaw openclaw-linear worktrees --prune <path>
openclaw openclaw-linear repos check
openclaw openclaw-linear repos sync

openclaw openclaw-linear prompts show
openclaw openclaw-linear prompts path
openclaw openclaw-linear prompts validate

openclaw openclaw-linear notify status
openclaw openclaw-linear notify test --channel <name>
openclaw openclaw-linear notify setup

openclaw openclaw-linear doctor [--fix] [--json]
openclaw openclaw-linear code-run doctor [--json]

openclaw openclaw-linear webhooks status
openclaw openclaw-linear webhooks setup [--url <url>] [--team <key>] [--dry-run]
openclaw openclaw-linear webhooks delete <id>
```

The zero-LLM `/dispatch` command supports:

```text
/dispatch list
/dispatch status <identifier>
/dispatch retry <identifier>
/dispatch escalate <identifier> [reason]
```

Gateway RPC methods are also registered for `dispatch.list`, `dispatch.get`, `dispatch.retry`, `dispatch.escalate`, `dispatch.cancel`, and `dispatch.stats`.

## Webhook behavior and deadlines

The webhook handler acknowledges HTTP requests immediately and performs pipeline work asynchronously. For AgentSession creation it emits an initial thought promptly so Linear does not mark the session unresponsive.

Supported agent-session mappings:

| Linear event | Plugin action |
|---|---|
| `created` | acknowledge, bind session, resolve profile/capability, start or resume work |
| `prompted` without signal | answer an elicitation, steer active Codex, or resume the bound session |
| `prompted` with `signal: "stop"` | stop the active run and complete the visible session |
| progress/tool events | emit `thought` and `action` activities |
| completion | emit final `response` and complete the session |
| failure | emit `error` or a blocking response with recovery guidance |

Session state is inferred by Linear from activities. The plugin serializes activity writes and fences late writes after completion so an old asynchronous callback cannot make a completed session look active again.

## Security model

- Configure webhook HMAC verification for every public deployment.
- Keep GitHub App PEM files owner-only (`0600` or stricter).
- Private keys remain on the gateway host.
- Tokens are short-lived and repository/role scoped.
- Dynamic issue text is passed through environment variables rather than interpolated into shell scripts.
- The Docker container is the coding sandbox; direct Codex inside it uses the no-inner-sandbox mode required by Docker.
- Review roles receive read-only repository policy and separate GitHub credentials.
- Agent commentary exposes summaries and progress, not private chain-of-thought.
- Never place OAuth tokens, PEM contents, or API keys in issue text, prompt overrides, or repository files.

## Troubleshooting

### Delegation creates no AgentSession

1. Confirm the Linear app has `app:assignable` and the AgentSession webhook category enabled.
2. Run `openclaw openclaw-linear status` and `webhooks status`.
3. Confirm the issue is delegated to the app user associated with this profile.
4. Check `delegationSessionGraceMs` only after verifying Linear is actually sending session events.

### A follow-up is queued

Queued messages are normal during tool calls and short steering quiet windows. Verify `enableCodexHarnessSteering: true` and a Codex-compatible harness model. Review/compaction turns defer the follow-up until their boundary.

### The session shows tools but no commentary

Check `linearProgressThoughts` and `reasoningLevel`, then ensure the agent/model emits commentary or reasoning summaries. Specialist messages are routed to their dedicated child AgentSession; the Apex parent intentionally shows orchestration-level commentary rather than duplicating every specialist message.

### A specialist child session is silent

Confirm the agent was spawned through native OpenClaw sessions and that the specialist is registered. Re-run:

```bash
openclaw openclaw-linear agents list
openclaw openclaw-linear agents provision --overwrite
```

### Repository clone or push fails

```bash
openclaw openclaw-linear github-apps status
chmod 600 /path/to/*.pem
```

Verify both Apps are installed on the repository and that their configured installation IDs match. Existing ticket containers retain their workspace; a newly granted repository may require a fresh container/run.

### Review fetches files from GitHub instead of using the checkout

Use container execution with the state-plan workflow and ensure container tools are enabled. Review phases should receive the prepared local PR checkout. Direct GitHub file tools are intentionally restricted for review roles.

### Webhook signature errors

Make sure the configured secret matches Linear's signing secret exactly. During rotation, configure both values comma-separated. Check that a reverse proxy forwards the raw request body unchanged.

### OAuth callback mismatch

`redirectUri` must exactly match the URI used in Linear. Behind a proxy, forward `Host` and `X-Forwarded-Proto`, or set `LINEAR_REDIRECT_URI` explicitly.

See [docs/troubleshooting.md](docs/troubleshooting.md) for lower-level diagnostics.

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
```

Tests use Vitest. The public configuration contract is `openclaw.plugin.json`; update the schema, README, and tests together when adding an option. Because the schema is strict, reading an undeclared key in implementation does not make that key user-configurable.

## License

MIT
