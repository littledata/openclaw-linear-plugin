import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { registerLinearProvider } from "./src/api/auth.js";
import { registerCli } from "./src/infra/cli.js";
import { createLinearTools } from "./src/tools/tools.js";
import { handleLinearWebhook } from "./src/pipeline/webhook.js";
import { handleOAuthCallback } from "./src/api/oauth-callback.js";
import { LinearAgentApi, resolveLinearToken } from "./src/api/linear-api.js";
import { createDispatchService } from "./src/pipeline/dispatch-service.js";
import { registerDispatchMethods } from "./src/gateway/dispatch-methods.js";
import { readPlanningState, setPlanningCache } from "./src/pipeline/planning-state.js";
import { createPlannerTools } from "./src/tools/planner-tools.js";
import { registerDispatchCommands } from "./src/infra/commands.js";
import { createDispatchHistoryTool } from "./src/tools/dispatch-history-tool.js";
import { readDispatchState as readStateForHook, listActiveDispatches as listActiveForHook } from "./src/pipeline/dispatch-state.js";
import { startTokenRefreshTimer, stopTokenRefreshTimer } from "./src/infra/token-refresh-timer.js";
import { reapExpiredContainers, CONTAINER_TTL_MS, repoWorkdir } from "./src/infra/container-runner.js";
import { codingEnabled } from "./src/pipeline/mode-config.js";
import { bindAgentRunToIssue, getIssueIdentifierForAgentRun, getActiveSessionByIdentifier, unbindAgentRunSession, resolveRequesterIssueIdentifier, } from "./src/pipeline/active-session.js";
import { ensureAssignmentInPlan, getAssignmentSnapshot, updateAssignmentStatus, } from "./src/pipeline/agent-plan.js";
import { SubagentActivityRelay, createSubagentActivityRelayState, } from "./src/pipeline/subagent-activity-relay.js";
import { getContainerRecord } from "./src/infra/container-registry.js";
import { resolveRole } from "./src/pipeline/roles.js";
import { buildWorkspacePrompt } from "./src/pipeline/workspace-prompt.js";
import { completeNativeSubagent, registerNativeSubagent, } from "./src/pipeline/native-subagent-batch.js";
import { bindSpecialistRuntimeIdentity, completeSpecialistAgentSession, createSpecialistAgentSession, getSpecialistByRuntimeIdentity, publishSpecialistPlanFromText, } from "./src/pipeline/specialist-agent-session.js";
import { buildImplementationWorkflowSystemPrompt, enforceImplementationSpawnParams, isImplementationLeadSession, } from "./src/pipeline/implementation-contract.js";
import { hostCodeToolBlockReason, reviewStateMutationBlockReason, } from "./src/tools/container-tool-policy.js";
let containerReaperTimer;
// Embedded/native agents initialise separate plugin runtimes inside the same
// gateway process. Keep child-to-parent routing and dedupe state process-wide so
// the runtime receiving child commentary can see the binding registered by the
// parent's `subagent_spawned` hook.
const sharedSubagentActivityState = createSubagentActivityRelayState();
/**
 * Cross-agent (isolated) subagents spawned by a coding lead: child session key →
 * { issue identifier, target agent id }. Populated on subagent_spawned so the
 * child's before_prompt_build can inject the ticket's container briefing (it
 * starts with a fresh context and no orchestrator-supplied workspace prompt);
 * cleared on subagent_ended.
 */
const spawnedSubagentIssue = new Map();
/**
 * Start the container reaper: an immediate sweep plus every 30 min, removing
 * per-issue containers past their TTL (default 24h). Persistent containers keep
 * resume fast; the reaper caps the idle tail.
 * @param api - the plugin API (for logging)
 * @param pluginConfig - plugin config (`containerTtlMs` override)
 */
function startContainerReaper(api, pluginConfig) {
    const ttlMs = typeof pluginConfig?.containerTtlMs === "number" ? pluginConfig.containerTtlMs : CONTAINER_TTL_MS;
    const sweep = () => {
        try {
            const removed = reapExpiredContainers(Date.now(), ttlMs);
            if (removed.length)
                api.logger.info(`[container-reaper] removed ${removed.length} expired container(s): ${removed.join(", ")}`);
        }
        catch (err) {
            api.logger.warn(`[container-reaper] sweep failed: ${err}`);
        }
    };
    sweep();
    containerReaperTimer = setInterval(sweep, 30 * 60_000);
    if (typeof containerReaperTimer.unref === "function")
        containerReaperTimer.unref();
}
export default function register(api) {
    const pluginConfig = api.pluginConfig;
    // Check token availability (config → env → auth profile store)
    const tokenInfo = resolveLinearToken(pluginConfig);
    const runtimeLinearApi = tokenInfo.accessToken
        ? new LinearAgentApi(tokenInfo.accessToken, {
            refreshToken: tokenInfo.refreshToken,
            expiresAt: tokenInfo.expiresAt,
        })
        : null;
    const subagentActivityRelay = new SubagentActivityRelay(runtimeLinearApi, api.logger, sharedSubagentActivityState, {
        onAssistantText: async (binding, text) => {
            if (!runtimeLinearApi || !binding.dedicatedSession)
                return;
            await publishSpecialistPlanFromText(runtimeLinearApi, binding.agentSessionId, text);
        },
    });
    api.agent.events.registerAgentEventSubscription({
        id: "linear-subagent-activity",
        description: "Relay native specialist progress into the parent Linear AgentSession",
        streams: ["tool", "item", "assistant"],
        handle: async (event) => {
            await subagentActivityRelay.agentEvent(event);
        },
    });
    if (!tokenInfo.accessToken) {
        api.logger.warn("Linear: no access token found. Options: (1) run OAuth flow, (2) set LINEAR_ACCESS_TOKEN env var, " +
            "(3) add accessToken to plugin config. Agent pipeline will not function without it.");
    }
    // Register Linear as an auth provider (OAuth flow with agent scopes)
    registerLinearProvider(api);
    // Register CLI commands: openclaw openclaw-linear auth|status
    api.registerCli(({ program }) => registerCli(program, api), {
        commands: ["openclaw-linear"],
    });
    // Register Linear tools for the agent
    api.registerTool((ctx) => {
        return createLinearTools(api, ctx);
    });
    // Register planner tools (context injected at runtime via setActivePlannerContext)
    api.registerTool(() => createPlannerTools());
    // Register dispatch_history tool for agent context
    api.registerTool(() => createDispatchHistoryTool(api, pluginConfig));
    // Register zero-LLM slash commands for dispatch ops
    registerDispatchCommands(api);
    // Register Linear webhook handler on a dedicated route
    api.registerHttpRoute({
        path: "/linear/webhook",
        auth: "plugin",
        match: "exact",
        handler: async (req, res) => {
            await handleLinearWebhook(api, req, res);
        },
    });
    // Back-compat route so existing production webhook URLs keep working.
    api.registerHttpRoute({
        path: "/hooks/linear",
        auth: "plugin",
        match: "exact",
        handler: async (req, res) => {
            await handleLinearWebhook(api, req, res);
        },
    });
    // Register OAuth callback route
    api.registerHttpRoute({
        path: "/linear/oauth/callback",
        auth: "plugin",
        match: "exact",
        handler: async (req, res) => {
            await handleOAuthCallback(api, req, res);
        },
    });
    // Register dispatch monitor service (stale detection, session hydration, cleanup)
    // ONLY when coding is enabled. It reads the (homedir-default, cross-profile-
    // shared) dispatch-state; a conversational-only profile would otherwise
    // stale-detect / reconcile another profile's coding dispatches.
    if (codingEnabled(pluginConfig)) {
        api.registerService(createDispatchService(api));
    }
    else {
        api.logger.info("Dispatch monitor disabled — coding is disabled on this profile.");
    }
    // Register dispatch gateway RPC methods (list, get, retry, escalate, cancel, stats)
    registerDispatchMethods(api);
    // Hydrate planning state on startup
    readPlanningState(pluginConfig?.planningStatePath).then((state) => {
        for (const session of Object.values(state.sessions)) {
            if (session.status === "interviewing" || session.status === "plan_review") {
                setPlanningCache(session);
                api.logger.info(`Planning: restored session for ${session.projectName} (${session.rootIdentifier})`);
            }
        }
    }).catch((err) => api.logger.warn(`Planning state hydration failed: ${err}`));
    // subagent_spawned — a coding lead (apex) delegated to a specialist subagent.
    // Cross-agent spawns MUST use context:"isolated", which gives the child a fresh
    // session NOT bound to the ticket — so its container_* tools can't resolve the
    // workspace. Bind the child run to the requester's issue here so the specialist
    // operates on the SAME per-ticket container, and record it so the child's
    // prompt build injects the container briefing.
    api.on("subagent_spawned", async (event, ctx) => {
        try {
            const childSessionKey = event.childSessionKey ?? ctx?.childSessionKey ?? "";
            const childAgentId = event.agentId ?? "";
            if (!childSessionKey || !childAgentId)
                return;
            const identifier = resolveRequesterIssueIdentifier(ctx?.requesterSessionKey);
            if (!identifier) {
                api.logger.warn(`subagent_spawned: could not resolve the ticket for ${childAgentId} (${childSessionKey}); ` +
                    "the subagent's container_* tools will not resolve a workspace");
                return;
            }
            // Bind by session key (matches the child tool ctx.sessionKey) AND run id so
            // the child resolves its container regardless of which id the ctx carries.
            bindAgentRunToIssue(childSessionKey, childAgentId, identifier);
            if (event.runId)
                bindAgentRunToIssue(event.runId, childAgentId, identifier);
            const spawnInfo = {
                identifier,
                agentId: childAgentId,
                childSessionKey,
                implementation: isImplementationLeadSession(ctx?.requesterSessionKey, identifier),
            };
            spawnedSubagentIssue.set(childSessionKey, spawnInfo);
            if (event.runId)
                spawnedSubagentIssue.set(event.runId, spawnInfo);
            registerNativeSubagent(identifier, childSessionKey);
            // Resolve the parent issue/session, then proactively create a distinct
            // Linear AgentSession for this specialist. The child session receives the
            // detailed tools/messages; Apex keeps only orchestration status.
            const activeSession = getActiveSessionByIdentifier(identifier);
            let parentAgentSessionId = activeSession?.agentSessionId;
            let issueId = activeSession?.issueId;
            if (!parentAgentSessionId || !issueId) {
                const state = await readStateForHook(pluginConfig?.dispatchStatePath);
                const dispatch = Object.values(state.dispatches.active).find((candidate) => candidate.issueIdentifier === identifier);
                parentAgentSessionId = dispatch?.agentSessionId;
                issueId = dispatch?.issueId;
            }
            if (parentAgentSessionId && issueId) {
                const role = resolveRole(childAgentId);
                const fallbackTask = `Complete the delegated ${role?.label ?? childAgentId} work for ${identifier}.`;
                await ensureAssignmentInPlan(identifier, {
                    key: childAgentId,
                    label: role?.label ?? childAgentId,
                    task: fallbackTask,
                    steps: [fallbackTask],
                });
                const assignment = getAssignmentSnapshot(identifier, childAgentId);
                const specialist = runtimeLinearApi
                    ? await createSpecialistAgentSession(runtimeLinearApi, {
                        issueId,
                        issueIdentifier: identifier,
                        parentAgentSessionId,
                        agentId: childAgentId,
                        agentLabel: role?.label ?? childAgentId,
                        childSessionKey,
                        task: assignment?.task ?? fallbackTask,
                        steps: assignment?.steps ?? [],
                    })
                    : null;
                if (specialist)
                    bindSpecialistRuntimeIdentity(event.runId, specialist);
                const activityBinding = {
                    issueIdentifier: identifier,
                    agentId: childAgentId,
                    agentLabel: role?.label ?? childAgentId,
                    agentSessionId: specialist?.agentSessionId ?? parentAgentSessionId,
                    dedicatedSession: Boolean(specialist),
                };
                const childIdentities = [childSessionKey, event.runId];
                subagentActivityRelay.bind(childIdentities, activityBinding);
                await subagentActivityRelay.announceStarted(childIdentities);
                if (specialist && runtimeLinearApi) {
                    await runtimeLinearApi.emitActivity(parentAgentSessionId, {
                        type: "thought",
                        body: `Delegated to ${specialist.agentLabel}. Its detailed progress is running in a separate AgentSession; ` +
                            `Apex is waiting for it to finish.${specialist.agentSessionUrl ? `\n\n${specialist.agentSessionUrl}` : ""}`,
                    }).catch(() => { });
                }
            }
            else {
                api.logger.warn(`subagent_spawned: no parent Linear AgentSession found for ${childAgentId} on ${identifier}; ` +
                    "child tools/messages will remain in the OpenClaw transcript");
            }
            api.logger.info(`subagent_spawned: bound ${childAgentId} (${childSessionKey}) to ${identifier}`);
            // Flip this specialist's row on the ticket's session plan to in-progress.
            await updateAssignmentStatus(identifier, childAgentId, "inProgress");
        }
        catch (err) {
            api.logger.warn(`subagent_spawned hook error: ${err}`);
        }
    });
    // subagent_ended — fires when a subagent session ends (proper lifecycle hook, new in 3.7)
    // This catches sessions_spawn sub-agents with structured outcome data.
    api.on("subagent_ended", async (event, ctx) => {
        const sessionKey = event.targetSessionKey ?? ctx?.childSessionKey ?? "";
        // Flip this specialist's session-plan row to completed/canceled before the
        // binding is released (the map holds the ticket identifier + specialist id).
        const spawnInfo = spawnedSubagentIssue.get(sessionKey) ?? (event.runId ? spawnedSubagentIssue.get(event.runId) : undefined);
        if (spawnInfo) {
            const specialist = getSpecialistByRuntimeIdentity(sessionKey) ??
                getSpecialistByRuntimeIdentity(event.runId);
            completeNativeSubagent(spawnInfo.identifier, spawnInfo.childSessionKey, event.outcome ?? "unknown", event.error ?? event.reason);
            await updateAssignmentStatus(spawnInfo.identifier, spawnInfo.agentId, event.outcome === "ok" ? "completed" : "canceled").catch((err) => api.logger.warn(`subagent_ended plan update error: ${err}`));
            await subagentActivityRelay.announceFinished([sessionKey, event.runId], event.outcome === "ok");
            if (specialist && runtimeLinearApi) {
                await completeSpecialistAgentSession(runtimeLinearApi, specialist, event.outcome === "ok");
                await runtimeLinearApi.emitActivity(specialist.parentAgentSessionId, {
                    type: "thought",
                    body: `${specialist.agentLabel} ${event.outcome === "ok" ? "finished" : "stopped"}; Apex is incorporating the specialist result.`,
                }).catch(() => { });
            }
        }
        // Release any ticket-container binding created at spawn (cross-agent subagent).
        if (sessionKey) {
            unbindAgentRunSession(sessionKey);
            spawnedSubagentIssue.delete(sessionKey);
        }
        if (event.runId) {
            unbindAgentRunSession(event.runId);
            spawnedSubagentIssue.delete(event.runId);
        }
        subagentActivityRelay.unbind([sessionKey, event.runId]);
        if (!sessionKey)
            return;
    });
    // Spawned specialists execute as separate OpenClaw sessions, outside the
    // parent's runAgent streaming callbacks. Relay their dynamic tool lifecycle
    // through the global hooks. The relay filters strictly to child session/run
    // ids registered by subagent_spawned, so parent tool cards are not duplicated.
    api.on("before_tool_call", async (event, ctx) => {
        const identifier = getIssueIdentifierForAgentRun(ctx?.sessionId, ctx?.sessionKey, ctx?.agentId);
        if (!identifier)
            return;
        const reason = hostCodeToolBlockReason(event.toolName ?? "") ??
            reviewStateMutationBlockReason(event.toolName ?? "", (event.params ?? {}), ctx?.agentId);
        if (!reason)
            return;
        api.logger.warn(`Blocked host code tool ${event.toolName} for ${identifier}; ticket code is container-only`);
        return { block: true, blockReason: reason };
    });
    api.on("before_tool_call", async (event, ctx) => {
        await subagentActivityRelay.toolStarted(event, ctx);
    });
    api.on("after_tool_call", async (event, ctx) => {
        await subagentActivityRelay.toolFinished(event, ctx);
    });
    // Native isolated children do not inherit Apex's injected system prompt.
    // Rewrite every implementation spawn at the tool boundary so its task carries
    // the same immutable commit-ownership contract, regardless of what Apex wrote.
    api.on("before_tool_call", async (event, ctx) => {
        if (event.toolName !== "sessions_spawn")
            return;
        const requesterSessionKey = ctx?.sessionKey ?? ctx?.sessionId ?? "";
        const identifier = resolveRequesterIssueIdentifier(requesterSessionKey);
        if (!identifier || !isImplementationLeadSession(requesterSessionKey, identifier))
            return;
        const params = (event.params ?? {});
        const childAgentId = typeof params.agentId === "string"
            ? params.agentId
            : typeof params.agent_id === "string"
                ? params.agent_id
                : "";
        const role = resolveRole(childAgentId);
        if (!role || role.kind !== "implement")
            return;
        const record = getContainerRecord(identifier);
        const branch = record?.branch ?? identifier;
        api.logger.info(`sessions_spawn: enforcing implementation contract for ${childAgentId} on ${identifier}`);
        return {
            params: enforceImplementationSpawnParams(params, {
                identifier,
                branch,
                roleLabel: role.label,
            }),
        };
    });
    // Persisted assistant messages provide an event-driven replacement for
    // transcript polling. Only visible text blocks are relayed; thinking and
    // reasoning blocks are deliberately excluded by the extractor.
    api.on("before_message_write", (event, ctx) => {
        void subagentActivityRelay.assistantMessage(event.message, [
            event.sessionKey,
            ctx.sessionKey,
        ]);
    });
    // Some harnesses report visible assistant text through llm_output without a
    // standard message write. Use it as a fallback; relay-level fingerprints
    // suppress duplicates when both hooks observe the same prose.
    api.on("llm_output", async (event, ctx) => {
        for (const text of event.assistantTexts ?? []) {
            await subagentActivityRelay.assistantText(text, [
                ctx.sessionKey,
                ctx.sessionId,
                ctx.runId,
                event.sessionId,
                event.runId,
            ]);
        }
    });
    api.logger.info("Dispatch lifecycle hooks registered: subagent_spawned, subagent_ended, tool activity, and assistant messages");
    // Inject recent dispatch history as context for worker/audit agents, and the
    // per-ticket container briefing for cross-agent (isolated) subagents.
    api.on("before_prompt_build", async (_event, ctx) => {
        try {
            const sessionKey = ctx?.sessionKey ?? "";
            // Cross-agent subagent: brief it about the ticket container it's bound to.
            // It started fresh (isolated), so it has no orchestrator workspace prompt.
            const spawned = spawnedSubagentIssue.get(sessionKey) ?? spawnedSubagentIssue.get(ctx?.sessionId ?? "");
            if (spawned) {
                const rec = getContainerRecord(spawned.identifier);
                const repos = (rec?.repos ?? []).map((r) => ({ name: r, workdir: repoWorkdir(r) }));
                const briefing = buildWorkspacePrompt({ identifier: spawned.identifier, repos, kind: "plan-implement" });
                const role = resolveRole(spawned.agentId);
                const persona = role ? `You are ${role.label}, ${role.summary}\n\n` : "";
                const progressVisibility = [
                    "LINEAR PROGRESS VISIBILITY: Your visible commentary is relayed live to the parent Linear AgentSession.",
                    "Before your first tool call, your first visible response MUST be headed `Plan:` and contain only a short numbered, step-by-step plan for your delegated slice.",
                    "Choose the concrete steps yourself from Apex's goal and handoff context; include the files or symbols you will inspect/change and how you will validate the result.",
                    "That response becomes this specialist AgentSession's checklist, so do not preface it with commentary or copy Apex's wording verbatim.",
                    "After every few tool batches, publish one concise progress update with the finding so far and next step.",
                    "Use visible commentary only; never expose private chain-of-thought or hidden reasoning.",
                ].join(" ");
                const implementationContract = spawned.implementation
                    ? buildImplementationWorkflowSystemPrompt({
                        identifier: spawned.identifier,
                        branch: rec?.branch ?? spawned.identifier,
                        audience: "specialist",
                        roleLabel: role?.label ?? spawned.agentId,
                    })
                    : "";
                return {
                    prependSystemContext: [persona + briefing, implementationContract, progressVisibility]
                        .filter(Boolean)
                        .join("\n\n"),
                };
            }
            if (!sessionKey.startsWith("linear-worker-") && !sessionKey.startsWith("linear-audit-"))
                return;
            const statePath = pluginConfig?.dispatchStatePath;
            const state = await readStateForHook(statePath);
            const active = listActiveForHook(state);
            // Include up to 3 recent active dispatches as context
            const recent = active.slice(0, 3);
            if (recent.length === 0)
                return;
            const lines = recent.map(d => `- **${d.issueIdentifier}** (${d.tier}): ${d.status}, attempt ${d.attempt}`);
            return {
                prependContext: `<dispatch-history>\nActive dispatches:\n${lines.join("\n")}\n</dispatch-history>\n\n`,
            };
        }
        catch {
            // Never block agent start for telemetry
        }
    });
    // Hard gate: prepend planning-only constraints to code_run when issue is not "started".
    // Even if the orchestrator LLM ignores scope rules, the coding agent receives hard constraints.
    api.on("before_tool_call", async (event, _ctx) => {
        if (event.toolName !== "code_run")
            return;
        const { getCurrentSession } = await import("./src/pipeline/active-session.js");
        const session = getCurrentSession();
        if (!session?.issueId)
            return; // Non-Linear context, allow
        // Check issue state
        const hookTokenInfo = resolveLinearToken(pluginConfig);
        if (!hookTokenInfo.accessToken)
            return;
        const hookLinearApi = new LinearAgentApi(hookTokenInfo.accessToken, {
            refreshToken: hookTokenInfo.refreshToken,
            expiresAt: hookTokenInfo.expiresAt,
        });
        try {
            const issue = await hookLinearApi.getIssueDetails(session.issueId);
            const stateType = issue?.state?.type ?? "";
            const isStarted = stateType === "started";
            if (!isStarted) {
                const constraint = [
                    "CRITICAL CONSTRAINT — PLANNING MODE ONLY:",
                    `This issue (${session.issueIdentifier}) is in "${issue?.state?.name ?? stateType}" state — NOT In Progress.`,
                    "You may ONLY:",
                    "- Read and explore files to understand the codebase",
                    "- Write plan files (PLAN.md, notes, design outlines)",
                    "- Search code to inform planning",
                    "You MUST NOT:",
                    "- Create, modify, or delete source code, config, or infrastructure files",
                    "- Run system commands that change state (deploys, installs, migrations)",
                    "- Make external API requests that modify data",
                    "- Build, implement, or scaffold any application code",
                    "Plan and explore ONLY. Do not implement anything.",
                    "---",
                ].join("\n");
                const originalPrompt = event.params?.prompt ?? "";
                return {
                    params: { ...event.params, prompt: `${constraint}\n${originalPrompt}` },
                };
            }
        }
        catch (err) {
            api.logger.warn(`before_tool_call: issue state check failed: ${err}`);
            // Don't block on failure — fall through to allow
        }
    });
    // Narration Guard: catch short "Let me explore..." responses that narrate intent
    // without actually calling tools, and append a warning for the user.
    const NARRATION_PATTERNS = [
        /let me (explore|look|investigate|check|dig|analyze|search|find|review|examine)/i,
        /i('ll| will) (explore|look into|investigate|check|dig into|analyze|search|find|review)/i,
        /let me (take a look|dive into|pull up|go through)/i,
    ];
    const MAX_SHORT_RESPONSE = 250;
    api.on("message_sending", (event) => {
        const text = event?.content ?? "";
        if (!text || text.length > MAX_SHORT_RESPONSE)
            return;
        const isNarration = NARRATION_PATTERNS.some((p) => p.test(text));
        if (!isNarration)
            return;
        api.logger.warn(`Narration guard triggered: "${text.slice(0, 80)}..."`);
        return {
            content: text +
                "\n\n⚠️ _Agent acknowledged but may not have completed the task. Try asking again or rephrase your request._",
        };
    });
    // Check CLI availability (Codex, Claude, Gemini)
    const cliChecks = {};
    const defaultBinDir = join(process.env.HOME ?? homedir(), ".npm-global", "bin");
    const cliBins = [
        ["codex", pluginConfig?.codexBin ?? join(defaultBinDir, "codex"), "npm install -g @openai/codex"],
        ["claude", pluginConfig?.claudeBin ?? join(defaultBinDir, "claude"), "npm install -g @anthropic-ai/claude-code"],
        ["gemini", pluginConfig?.geminiBin ?? join(defaultBinDir, "gemini"), "npm install -g @anthropic-ai/gemini-cli"],
    ];
    for (const [name, bin, installCmd] of cliBins) {
        try {
            const raw = execFileSync(bin, ["--version"], {
                encoding: "utf8",
                timeout: 15_000,
                env: { ...process.env, CLAUDECODE: undefined },
            }).trim();
            cliChecks[name] = raw || "unknown";
        }
        catch {
            // Fallback: check if the file exists (execFileSync can fail in worker contexts)
            try {
                require("node:fs").accessSync(bin, require("node:fs").constants.X_OK);
                cliChecks[name] = "installed (version check skipped)";
            }
            catch {
                cliChecks[name] = "not found";
                api.logger.warn(`${name} CLI not found at ${bin}. The ${name}_run tool will fail. Install with: ${installCmd}`);
            }
        }
    }
    const agentId = pluginConfig?.defaultAgentId ?? "default";
    const cliSummary = Object.entries(cliChecks).map(([k, v]) => `${k}: ${v}`).join(", ");
    api.logger.info(`Linear agent extension registered (agent: ${agentId}, token: ${tokenInfo.source !== "none" ? `${tokenInfo.source}` : "missing"}, ${cliSummary})`);
    // Start proactive token refresh timer (runs immediately, then every 6h)
    startTokenRefreshTimer(api, pluginConfig);
    // Start the container reaper (immediate sweep + every 30 min) — ONLY when this
    // profile runs the coding pipeline. The reaper is host-wide (it reaps any
    // labeled container not in THIS profile's registry as an "orphan"), so a
    // conversational-only profile sharing the Docker host would otherwise destroy
    // the coding profile's ticket containers. No coding → no containers → no reaper.
    if (codingEnabled(pluginConfig)) {
        startContainerReaper(api, pluginConfig);
    }
    else {
        api.logger.info("Container reaper disabled — coding is disabled on this profile.");
    }
    // Clean up timers on process exit
    process.on("beforeExit", () => {
        stopTokenRefreshTimer();
        if (containerReaperTimer)
            clearInterval(containerReaperTimer);
    });
}
