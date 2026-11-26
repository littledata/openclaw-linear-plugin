/** Prefix that visually nests a specialist assignment under its phase. */
const ASSIGNMENT_PREFIX = "↳ ";
/** Prefix that visually nests a step under its specialist (glyph conveys depth
 *  even if a renderer collapses the leading whitespace). */
const STEP_PREFIX = "    • ";
/** Normalize an agent/role id for tolerant matching (lowercase, strip namespace). */
function normalizeKey(id) {
    const raw = id.trim().toLowerCase();
    const parts = raw.split(/[:/]/);
    return parts[parts.length - 1] || raw;
}
/** Remove a model-repeated specialist label before the renderer adds it. */
function normalizeAssignmentTask(label, task) {
    const normalized = task.trim();
    const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const withoutLabel = normalized
        .replace(new RegExp(`^${escapedLabel}\\s*(?:—|–|-|:)\\s*`, "i"), "")
        .trim();
    return withoutLabel || normalized;
}
/**
 * Builds and pushes a Linear AgentSession plan for one dispatch. Apex sessions
 * show only its validated specialist assignments and final review. Other phase
 * types retain the legacy flattened representation. Each `flush()` replaces the
 * entire plan (Linear requires full replacement).
 */
export class SessionPlan {
    opts;
    phases = [];
    /** Implement phase rendered as Apex orchestration stages instead of one
     * opaque "Implement" row. */
    apexPhaseIndex = null;
    /** Remains false until Apex's model output has passed plan validation. */
    apexPlanReady = false;
    apexReviewStatus = "pending";
    /**
     * @param opts - Linear API handle, target session id, enable flag, logger
     */
    constructor(opts) {
        this.opts = opts;
    }
    /** Whether this plan can actually be pushed (enabled + a session to target). */
    get active() {
        return this.opts.enabled && typeof this.opts.agentSessionId === "string" && !!this.opts.agentSessionId;
    }
    /**
     * Seed the top-level phase rows (all `pending`), in execution order.
     * @param labels - human phase labels, e.g. ["Implement", "Code review", "QA"]
     */
    initPhases(labels) {
        this.phases = labels.map((label) => ({ label, status: "pending", assignments: [] }));
    }
    /**
     * Render one phase as Apex's explicit orchestration lifecycle once its model
     * has produced validated specialist assignments.
     * @param index - the plan-implement phase index
     */
    configureApexOrchestration(index) {
        this.apexPhaseIndex = index;
        this.apexPlanReady = false;
        this.apexReviewStatus = "pending";
    }
    /**
     * Set a phase row's status by its index in the phase list.
     * @param index - phase index (matches the orchestrator's phaseIndex)
     * @param status - new lifecycle status
     */
    setPhaseStatus(index, status) {
        const node = this.phases[index];
        if (!node)
            return;
        node.status = status;
        if (index !== this.apexPhaseIndex)
            return;
        if (status === "completed") {
            this.apexReviewStatus = "completed";
        }
        else if (status === "canceled") {
            if (this.apexReviewStatus !== "completed")
                this.apexReviewStatus = "canceled";
        }
    }
    /**
     * Attach (replace) validated specialist assignments. Their internal steps are
     * retained for child handoff but omitted from Apex's visible checklist.
     * @param index - phase index to nest under
     * @param assignments - specialist rows (key + label + ordered steps)
     */
    setAssignments(index, assignments) {
        const node = this.phases[index];
        if (!node)
            return;
        node.assignments = assignments.map((a) => ({
            key: normalizeKey(a.key),
            label: a.label,
            task: normalizeAssignmentTask(a.label, a.task || a.steps[0] || `${a.label} assignment`),
            status: "pending",
            steps: a.steps.map((content) => ({ content, status: "pending" })),
        }));
        if (index === this.apexPhaseIndex)
            this.apexPlanReady = true;
    }
    /**
     * Update one specialist assignment's status (and cascade to its steps) by its
     * match key, searching every phase. `inProgress` marks the specialist active
     * (steps stay pending — we can't see individual step progress); `completed`
     * marks the specialist and all its steps done; `canceled` cancels the
     * specialist and any not-yet-done steps.
     * @param key - the specialist agent/role id (matched case-insensitively)
     * @param status - the new status
     * @returns true if a matching assignment was found and updated
     */
    setAssignmentStatus(key, status) {
        const target = normalizeKey(key);
        for (const phase of this.phases) {
            const assignment = phase.assignments.find((a) => a.key === target);
            if (!assignment)
                continue;
            assignment.status = status;
            if (status === "completed") {
                assignment.steps = assignment.steps.map((s) => ({ ...s, status: "completed" }));
            }
            else if (status === "canceled") {
                assignment.steps = assignment.steps.map((s) => s.status === "completed" ? s : { ...s, status: "canceled" });
            }
            if (this.phases[this.apexPhaseIndex ?? -1]?.assignments.length &&
                this.phases[this.apexPhaseIndex ?? -1]?.assignments.every((a) => a.status === "completed" || a.status === "canceled")) {
                this.apexReviewStatus = "inProgress";
            }
            return true;
        }
        return false;
    }
    /**
     * Set every specialist assignment (and its steps) of a phase to one status —
     * used as a fallback when no per-specialist lifecycle signal is available
     * (e.g. the direct-codex path) or when a phase completes wholesale.
     * @param index - phase index whose assignments to update
     * @param status - new lifecycle status
     */
    setPhaseAssignmentsStatus(index, status) {
        const node = this.phases[index];
        if (!node)
            return;
        node.assignments = node.assignments.map((a) => ({
            ...a,
            status,
            steps: a.steps.map((s) => ({ ...s, status })),
        }));
        if (index === this.apexPhaseIndex) {
            if (status === "completed")
                this.apexReviewStatus = "completed";
            else if (status === "canceled")
                this.apexReviewStatus = "canceled";
        }
    }
    /** Flatten the current model into Linear's plan rows. */
    toSteps() {
        if (this.apexPhaseIndex !== null) {
            if (!this.apexPlanReady)
                return [];
            const phase = this.phases[this.apexPhaseIndex];
            if (!phase)
                return [];
            return [
                ...phase.assignments.map((assignment) => ({
                    content: `${assignment.label} — ${assignment.task}`,
                    status: assignment.status,
                })),
                {
                    content: "Apex — Review specialist work and validate the combined change",
                    status: this.apexReviewStatus,
                },
            ];
        }
        const steps = [];
        for (const phase of this.phases) {
            steps.push({ content: phase.label, status: phase.status });
            for (const assignment of phase.assignments) {
                steps.push({ content: `${ASSIGNMENT_PREFIX}${assignment.label}`, status: assignment.status });
                for (const step of assignment.steps) {
                    steps.push({ content: `${STEP_PREFIX}${step.content}`, status: step.status });
                }
            }
        }
        return steps;
    }
    /**
     * Read one specialist assignment for child-session creation.
     * @param key - specialist agent/role id
     * @returns the assignment task and steps, or undefined when not planned
     */
    getAssignment(key) {
        const target = normalizeKey(key);
        for (const phase of this.phases) {
            const assignment = phase.assignments.find((candidate) => candidate.key === target);
            if (!assignment)
                continue;
            return {
                label: assignment.label,
                task: assignment.task,
                steps: assignment.steps.map((step) => step.content),
            };
        }
        return undefined;
    }
    /**
     * Add an unplanned specialist that Apex spawned dynamically.
     * @param assignment - specialist identity and fallback task
     */
    addAssignment(assignment) {
        if (this.getAssignment(assignment.key))
            return;
        const index = this.apexPhaseIndex ?? 0;
        const node = this.phases[index];
        if (!node)
            return;
        node.assignments.push({
            key: normalizeKey(assignment.key),
            label: assignment.label,
            task: assignment.task || assignment.steps[0] || `${assignment.label} assignment`,
            status: "pending",
            steps: assignment.steps.map((content) => ({ content, status: "pending" })),
        });
        if (index === this.apexPhaseIndex)
            this.apexPlanReady = true;
    }
    /** Push the current plan to Linear (full replacement). Best-effort. */
    async flush() {
        if (!this.active)
            return;
        const plan = this.toSteps();
        if (!plan.length)
            return;
        try {
            await this.opts.linearApi.updateSession(this.opts.agentSessionId, { plan });
        }
        catch (err) {
            this.opts.logger?.warn(`[agent-plan] could not update session plan: ${err}`);
        }
    }
}
const plansByIssue = new Map();
/**
 * Create (and register) a SessionPlan for a dispatch, replacing any prior one.
 * @param key - dispatch registry key (the ticket identifier, e.g. "CORE-1751")
 * @param opts - SessionPlan options
 * @returns the new SessionPlan
 */
export function createSessionPlan(key, opts) {
    const plan = new SessionPlan(opts);
    plansByIssue.set(key, plan);
    return plan;
}
/**
 * Look up the SessionPlan registered for a dispatch, if any.
 * @param key - dispatch registry key (ticket identifier)
 * @returns the SessionPlan or undefined
 */
export function getSessionPlan(key) {
    return plansByIssue.get(key);
}
/**
 * Read a specialist assignment from the active Apex plan.
 * @param key - ticket identifier
 * @param agentKey - specialist role id
 * @returns the planned specialist task and ordered steps
 */
export function getAssignmentSnapshot(key, agentKey) {
    return plansByIssue.get(key)?.getAssignment(agentKey);
}
/**
 * Ensure a dynamically spawned specialist appears in Apex's orchestration
 * checklist even when it was not in the original structured plan.
 * @param key - ticket identifier
 * @param assignment - specialist identity and fallback task
 */
export async function ensureAssignmentInPlan(key, assignment) {
    const plan = plansByIssue.get(key);
    if (!plan || plan.getAssignment(assignment.key))
        return;
    plan.addAssignment(assignment);
    await plan.flush();
}
/**
 * Drop the SessionPlan registered for a dispatch (end of run).
 * @param key - dispatch registry key (ticket identifier)
 */
export function disposeSessionPlan(key) {
    plansByIssue.delete(key);
}
/**
 * Flip a specialist assignment's live status on the registered plan and push it
 * to Linear. Called from the subagent lifecycle hooks as each spawned specialist
 * starts (`inProgress`) and finishes (`completed` / `canceled`). Best-effort.
 * @param key - dispatch registry key (ticket identifier)
 * @param agentKey - the specialist agent/role id that spawned or ended
 * @param status - the new status for that specialist
 */
export async function updateAssignmentStatus(key, agentKey, status) {
    const plan = plansByIssue.get(key);
    if (!plan)
        return;
    if (plan.setAssignmentStatus(agentKey, status))
        await plan.flush();
}
