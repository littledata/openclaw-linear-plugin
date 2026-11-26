/**
 * Owns the Linear AgentSession created for each native OpenClaw specialist.
 * The parent Apex session keeps orchestration status; detailed specialist
 * commentary and tool calls are routed to the child session.
 */
import type { ActivityContent } from "../api/linear-api.js";

export interface SpecialistSessionApi {
  createSessionOnIssue(issueId: string): Promise<{
    sessionId: string | null;
    url?: string | null;
    error?: string;
  }>;
  emitActivity(agentSessionId: string, content: ActivityContent): Promise<void>;
  updateSession(
    agentSessionId: string,
    input: { plan?: Array<{ content: string; status: string }> },
  ): Promise<void>;
  completeSession(agentSessionId: string, body: string): Promise<void>;
}

export interface SpecialistSessionRecord {
  issueId: string;
  issueIdentifier: string;
  parentAgentSessionId: string;
  agentSessionId: string;
  agentSessionUrl?: string | null;
  agentId: string;
  agentLabel: string;
  childSessionKey: string;
  task: string;
  /** Apex's private implementation handoff; supplied to the child prompt. */
  steps: string[];
  /** Detailed checklist authored by the specialist in its first visible reply. */
  publishedPlan?: string[];
  active: boolean;
}

interface PendingCreation extends Omit<SpecialistSessionRecord, "agentSessionId" | "active"> {
  nonce: string;
}

const byLinearSession = new Map<string, SpecialistSessionRecord>();
const byRuntimeIdentity = new Map<string, SpecialistSessionRecord>();
const pendingByIssue = new Map<string, PendingCreation[]>();
const creationChains = new Map<string, Promise<void>>();

function childPlan(
  steps: string[],
  state: "running" | "complete" | "canceled",
): Array<{ content: string; status: string }> {
  const terminal = state !== "running";
  const terminalStatus = state === "complete" ? "completed" : "canceled";
  return steps.map((content, index) => ({
    content,
    status: terminal ? terminalStatus : index === 0 ? "inProgress" : "pending",
  }));
}

/**
 * Parse the specialist's explicit first-response plan. Requiring a `Plan`
 * heading prevents ordinary progress bullets from accidentally replacing the
 * AgentSession checklist.
 * @param text - visible specialist response
 * @returns ordered plan items, or an empty list when no explicit plan exists
 */
export function parseSpecialistPlan(text: string): string[] {
  const lines = text.split(/\r?\n/);
  const heading = lines.findIndex((line) => /^\s{0,3}(?:#{1,3}\s*)?plan\s*:?\s*$/i.test(line));
  if (heading >= 0) {
    const steps: string[] = [];
    for (const line of lines.slice(heading + 1)) {
      const match = line.match(/^\s*(?:\d+[.)]|[-*])\s+(?:\[[ xX]\]\s*)?(.+?)\s*$/);
      if (!match) {
        if (steps.length && line.trim()) break;
        continue;
      }
      const content = match[1]
        .replace(/\*\*/g, "")
        .trim();
      if (content) steps.push(content);
      if (steps.length >= 10) break;
    }
    if (steps.length >= 2) return steps;
  }

  // Some models keep their first visible response on one line, for example:
  // "Started the task. Plan: 1. Inspect the PR 2. Update config 3. Validate".
  // The plan is still specialist-authored and structurally unambiguous, so
  // accept it instead of leaving the child AgentSession without a checklist.
  const inlinePlan = /(?:^|\s)(?:#{1,3}\s*)?plan\s*:\s*/i.exec(text);
  if (!inlinePlan) return [];
  const bodyStart = inlinePlan.index + inlinePlan[0].length;
  const body = text.slice(bodyStart);
  const markers = [...body.matchAll(/(?:^|\s)(\d{1,2})[.)]\s+/g)];
  if (markers.length < 2) return [];
  return markers
    .slice(0, 10)
    .map((marker, index, all) => {
      const start = (marker.index ?? 0) + marker[0].length;
      const end = all[index + 1]?.index ?? body.length;
      return body.slice(start, end).replace(/\*\*/g, "").trim();
    })
    .filter(Boolean);
}

/**
 * Create a Linear AgentSession for a spawned specialist. The session starts
 * without a checklist; the specialist publishes its own plan in its first
 * visible response.
 * The pending marker is installed before the mutation so the resulting
 * `created` webhook cannot accidentally start another Apex pipeline.
 * @param api - authenticated Linear API
 * @param input - parent issue/session and specialist assignment metadata
 * @returns the child session record, or null when Linear rejected creation
 */
export async function createSpecialistAgentSession(
  api: SpecialistSessionApi,
  input: Omit<SpecialistSessionRecord, "agentSessionId" | "active">,
): Promise<SpecialistSessionRecord | null> {
  const previous = creationChains.get(input.issueId) ?? Promise.resolve();
  let release!: () => void;
  const ownTurn = new Promise<void>((resolve) => { release = resolve; });
  const chain = previous.catch(() => {}).then(() => ownTurn);
  creationChains.set(input.issueId, chain);
  await previous.catch(() => {});
  try {
    const pending: PendingCreation = {
      ...input,
      nonce: `${Date.now()}-${Math.random()}`,
    };
    pendingByIssue.set(input.issueId, [
      ...(pendingByIssue.get(input.issueId) ?? []),
      pending,
    ]);
    const created = await api.createSessionOnIssue(input.issueId);
    if (!created.sessionId) {
      removePending(pending);
      return null;
    }
    const existing = byLinearSession.get(created.sessionId);
    const record: SpecialistSessionRecord = existing ?? {
      ...input,
      agentSessionId: created.sessionId,
      agentSessionUrl: created.url,
      active: true,
    };
    if (created.url) record.agentSessionUrl = created.url;
    byLinearSession.set(record.agentSessionId, record);
    byRuntimeIdentity.set(input.childSessionKey, record);
    removePending(pending);
    await api.emitActivity(record.agentSessionId, {
      type: "thought",
      body: `${record.agentLabel} started this delegated task from Apex:\n\n${record.task}`,
    }).catch(() => {});
    return record;
  } finally {
    release();
    if (creationChains.get(input.issueId) === chain) creationChains.delete(input.issueId);
  }
}

/**
 * Claim a proactively-created specialist session webhook. Returns null for a
 * normal user-created/delegated Apex session.
 * @param issueId - Linear issue id
 * @param agentSessionId - newly-created Linear AgentSession id
 * @returns the specialist record when this creation belongs to a child
 */
export function claimSpecialistAgentSession(
  issueId: string,
  agentSessionId: string,
): SpecialistSessionRecord | null {
  const known = byLinearSession.get(agentSessionId);
  if (known) return known;
  const pending = pendingByIssue.get(issueId)?.[0];
  if (!pending) return null;
  const { nonce: _nonce, ...input } = pending;
  const record: SpecialistSessionRecord = {
    ...input,
    agentSessionId,
    active: true,
  };
  byLinearSession.set(agentSessionId, record);
  byRuntimeIdentity.set(record.childSessionKey, record);
  removePending(pending);
  return record;
}

/** Bind another OpenClaw identity (such as run id) to a child session. */
export function bindSpecialistRuntimeIdentity(
  identity: string | undefined,
  record: SpecialistSessionRecord,
): void {
  if (identity) byRuntimeIdentity.set(identity, record);
}

/** Look up a specialist session from its Linear session id. */
export function getSpecialistByLinearSession(
  agentSessionId: string,
): SpecialistSessionRecord | null {
  return byLinearSession.get(agentSessionId) ?? null;
}

/** Look up a specialist session from an OpenClaw child session/run identity. */
export function getSpecialistByRuntimeIdentity(
  identity: string | undefined,
): SpecialistSessionRecord | null {
  return identity ? byRuntimeIdentity.get(identity) ?? null : null;
}

/**
 * Publish a specialist-authored numbered plan to its Linear AgentSession once.
 * Later progress messages cannot replace the original checklist.
 * @param api - authenticated Linear API
 * @param agentSessionId - child Linear AgentSession id
 * @param text - visible assistant response that may contain a plan
 * @returns true when a new plan was accepted and published
 */
export async function publishSpecialistPlanFromText(
  api: SpecialistSessionApi,
  agentSessionId: string,
  text: string,
): Promise<boolean> {
  const record = byLinearSession.get(agentSessionId);
  if (!record || record.publishedPlan?.length) return false;
  const plan = parseSpecialistPlan(text);
  if (!plan.length) return false;
  record.publishedPlan = plan;
  await api.updateSession(record.agentSessionId, {
    plan: childPlan(plan, "running"),
  }).catch(() => {});
  return true;
}

/**
 * Complete the specialist's own plan/session and keep the record for history
 * and late prompted-webhook classification.
 * @param api - authenticated Linear API
 * @param record - child session record
 * @param success - whether the specialist completed normally
 */
export async function completeSpecialistAgentSession(
  api: SpecialistSessionApi,
  record: SpecialistSessionRecord,
  success: boolean,
): Promise<void> {
  record.active = false;
  if (record.publishedPlan?.length) {
    await api.updateSession(record.agentSessionId, {
      plan: childPlan(record.publishedPlan, success ? "complete" : "canceled"),
    }).catch(() => {});
  }
  await api.completeSession(
    record.agentSessionId,
    success
      ? `Finished the delegated ${record.agentLabel} task and returned the result to Apex.`
      : `${record.agentLabel} stopped before completing the delegated task.`,
  ).catch(() => {});
}

function removePending(target: PendingCreation): void {
  const pending = (pendingByIssue.get(target.issueId) ?? []).filter(
    (candidate) => candidate.nonce !== target.nonce,
  );
  if (pending.length) pendingByIssue.set(target.issueId, pending);
  else pendingByIssue.delete(target.issueId);
}
