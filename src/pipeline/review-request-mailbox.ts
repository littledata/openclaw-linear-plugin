/**
 * Durable review requests shared by the LilAgent, LilCoder and LilReviewer
 * gateway profiles.
 *
 * The profiles run in separate OpenClaw processes on one host, so requests are
 * exchanged through one lock-protected JSON file. A request either targets a
 * Linear issue (LilReviewer runs the Code Review plan in that issue's
 * AgentSession) or only a GitHub pull request (LilReviewer runs the same review
 * roles without touching Linear and publishes its verdict on the PR).
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { acquireLock, releaseLock } from "../infra/file-lock.js";

export type ReviewRequestStatus = "pending" | "running" | "done" | "failed";
export type ReviewRequestOrigin = "lilagent" | "lilcoder" | "mention";

export interface ReviewRequest {
  id: string;
  prUrl?: string;
  repo?: string;
  prNumber?: number;
  issueId?: string;
  issueIdentifier?: string;
  instruction?: string;
  requestedBy: ReviewRequestOrigin;
  requestedVia?: string;
  requestedAt: string;
  status: ReviewRequestStatus;
  claimedAt?: string;
  finishedAt?: string;
  securityVerdict?: string;
  reviewVerdict?: string;
  summary?: string;
}

interface ReviewRequestStore {
  version: 1;
  requests: Record<string, ReviewRequest>;
}

export interface ReviewRequestsConfig {
  enabled?: boolean;
  consume?: boolean;
  mentions?: boolean;
  mailboxPath?: string;
  pollMs?: number;
}

export const REVIEW_REQUEST_TIMEOUT_MS = 2 * 60 * 60_000;
const FINISHED_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const MAX_INSTRUCTION_CHARS = 4_000;
const MAX_SUMMARY_CHARS = 2_000;

/** Read the `reviewRequests` plugin config block. */
export function reviewRequestsConfig(pluginConfig?: Record<string, unknown>): ReviewRequestsConfig {
  const raw = pluginConfig?.reviewRequests;
  return raw && typeof raw === "object" ? (raw as ReviewRequestsConfig) : {};
}

/** Resolve the shared mailbox path. Every profile must resolve the same file. */
export function resolveReviewRequestMailboxPath(configPath?: string): string {
  if (!configPath) return join(homedir(), ".openclaw", "linear-review-requests.json");
  if (configPath.startsWith("~/")) return join(homedir(), configPath.slice(2));
  return configPath;
}

/** Mailbox path for a profile's plugin config. */
export function reviewRequestMailboxPath(pluginConfig?: Record<string, unknown>): string {
  return resolveReviewRequestMailboxPath(reviewRequestsConfig(pluginConfig).mailboxPath);
}

/** Canonical form used to detect duplicate requests for one PR. */
export function normalizePullRequestUrl(url: string): string {
  const match = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)\/?$/i.exec(url.trim());
  if (!match) return url.trim();
  return `https://github.com/${match[1]}/${match[2].replace(/\.git$/i, "")}/pull/${match[3]}`.toLowerCase();
}

function isActive(request: ReviewRequest): boolean {
  return request.status === "pending" || request.status === "running";
}

function emptyStore(): ReviewRequestStore {
  return { version: 1, requests: {} };
}

function parseStore(text: string): ReviewRequestStore {
  try {
    const parsed = JSON.parse(text) as Partial<ReviewRequestStore>;
    return {
      version: 1,
      requests: parsed.requests && typeof parsed.requests === "object" ? parsed.requests : {},
    };
  } catch {
    return emptyStore();
  }
}

function readStoreSync(filePath: string): ReviewRequestStore {
  if (!existsSync(filePath)) return emptyStore();
  try {
    return parseStore(readFileSync(filePath, "utf8"));
  } catch {
    return emptyStore();
  }
}

/** Expire abandoned claims and drop finished requests older than a week. */
function housekeep(store: ReviewRequestStore, now: number): void {
  for (const [id, request] of Object.entries(store.requests)) {
    if (request.status === "running") {
      const claimedAt = Date.parse(request.claimedAt ?? request.requestedAt);
      if (Number.isFinite(claimedAt) && now - claimedAt > REVIEW_REQUEST_TIMEOUT_MS) {
        store.requests[id] = {
          ...request,
          status: "failed",
          finishedAt: new Date(now).toISOString(),
          summary: "stale claim: the review did not finish within 2 hours",
        };
      }
      continue;
    }
    if (request.status === "done" || request.status === "failed") {
      const finishedAt = Date.parse(request.finishedAt ?? request.requestedAt);
      if (Number.isFinite(finishedAt) && now - finishedAt > FINISHED_MAX_AGE_MS) {
        delete store.requests[id];
      }
    }
  }
}

/**
 * Run one read-modify-write cycle under the cross-process lock.
 * @param filePath - mailbox path
 * @param mutate - receives the live store; its return value is passed through
 * @returns the mutator's result
 */
async function withStore<T>(
  filePath: string,
  mutate: (store: ReviewRequestStore, now: number) => T,
): Promise<T> {
  await fs.mkdir(dirname(filePath), { recursive: true });
  await acquireLock(filePath);
  try {
    let store = emptyStore();
    try {
      store = parseStore(await fs.readFile(filePath, "utf8"));
    } catch (err: any) {
      if (err?.code !== "ENOENT") throw err;
    }
    const now = Date.now();
    housekeep(store, now);
    const result = mutate(store, now);
    const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    await fs.writeFile(tempPath, `${JSON.stringify(store, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await fs.rename(tempPath, filePath);
    return result;
  } finally {
    await releaseLock(filePath);
  }
}

export class ReviewRequestConflictError extends Error {
  constructor(message: string, readonly existing: ReviewRequest) {
    super(message);
    this.name = "ReviewRequestConflictError";
  }
}

interface NewRequestInput {
  prUrl?: string;
  repo?: string;
  prNumber?: number;
  issueId?: string;
  issueIdentifier?: string;
  instruction?: string;
  requestedBy: ReviewRequestOrigin;
  requestedVia?: string;
}

function buildRequest(input: NewRequestInput, now: number, status: ReviewRequestStatus): ReviewRequest {
  const instruction = input.instruction?.trim();
  return {
    id: randomUUID(),
    ...(input.prUrl ? { prUrl: input.prUrl.trim() } : {}),
    ...(input.repo ? { repo: input.repo } : {}),
    ...(typeof input.prNumber === "number" ? { prNumber: input.prNumber } : {}),
    ...(input.issueId ? { issueId: input.issueId } : {}),
    ...(input.issueIdentifier ? { issueIdentifier: input.issueIdentifier } : {}),
    ...(instruction ? { instruction: instruction.slice(0, MAX_INSTRUCTION_CHARS) } : {}),
    requestedBy: input.requestedBy,
    ...(input.requestedVia ? { requestedVia: input.requestedVia } : {}),
    requestedAt: new Date(now).toISOString(),
    status,
    ...(status === "running" ? { claimedAt: new Date(now).toISOString() } : {}),
  };
}

/**
 * Queue a review of a pull request with no Linear issue.
 * @throws ReviewRequestConflictError when the same PR is already queued or running
 */
export async function enqueuePullRequestReview(
  input: Omit<NewRequestInput, "issueId" | "issueIdentifier"> & { prUrl: string },
  filePath: string,
): Promise<ReviewRequest> {
  return withStore(filePath, (store, now) => {
    const key = normalizePullRequestUrl(input.prUrl);
    const existing = Object.values(store.requests).find(
      (request) => !request.issueId && isActive(request) && request.prUrl &&
        normalizePullRequestUrl(request.prUrl) === key,
    );
    if (existing) {
      throw new ReviewRequestConflictError(
        `A review of ${input.prUrl} is already ${existing.status} (request ${existing.id}).`,
        existing,
      );
    }
    const request = buildRequest(input, now, "pending");
    store.requests[request.id] = request;
    return request;
  });
}

/**
 * Record a review hand-off for a Linear issue. A pending hand-off for the same
 * issue is replaced; a running one is a conflict. Pass `claim` to record the
 * request as already running (an @mention starts its review immediately).
 */
export async function saveIssueReviewRequest(
  input: NewRequestInput & { issueId: string },
  filePath: string,
  options: { claim?: boolean } = {},
): Promise<ReviewRequest> {
  return withStore(filePath, (store, now) => {
    for (const [id, request] of Object.entries(store.requests)) {
      if (request.issueId !== input.issueId || !isActive(request)) continue;
      if (request.status === "running") {
        throw new ReviewRequestConflictError(
          `A review of ${input.issueIdentifier ?? input.issueId} is already running (request ${request.id}).`,
          request,
        );
      }
      delete store.requests[id];
    }
    const request = buildRequest(input, now, options.claim ? "running" : "pending");
    store.requests[request.id] = request;
    return request;
  });
}

/** Claim the pending hand-off for an issue (pending → running). */
export async function claimIssueReviewRequest(
  issueId: string,
  filePath: string,
): Promise<ReviewRequest | undefined> {
  return withStore(filePath, (store, now) => {
    const request = Object.values(store.requests)
      .filter((candidate) => candidate.issueId === issueId && candidate.status === "pending")
      .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))
      .at(-1);
    if (!request) return undefined;
    request.status = "running";
    request.claimedAt = new Date(now).toISOString();
    return { ...request };
  });
}

/** Claim the oldest pending pull-request-only request (pending → running). */
export async function claimNextPullRequestReview(filePath: string): Promise<ReviewRequest | undefined> {
  return withStore(filePath, (store, now) => {
    const request = Object.values(store.requests)
      .filter((candidate) => !candidate.issueId && candidate.status === "pending")
      .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))[0];
    if (!request) return undefined;
    request.status = "running";
    request.claimedAt = new Date(now).toISOString();
    return { ...request };
  });
}

/** Record the outcome of a claimed request. */
export async function finishReviewRequest(
  id: string,
  outcome: {
    status: "done" | "failed";
    securityVerdict?: string;
    reviewVerdict?: string;
    summary?: string;
  },
  filePath: string,
): Promise<ReviewRequest | undefined> {
  return withStore(filePath, (store, now) => {
    const request = store.requests[id];
    if (!request) return undefined;
    request.status = outcome.status;
    request.finishedAt = new Date(now).toISOString();
    if (outcome.securityVerdict) request.securityVerdict = outcome.securityVerdict.slice(0, 500);
    if (outcome.reviewVerdict) request.reviewVerdict = outcome.reviewVerdict.slice(0, 500);
    if (outcome.summary) request.summary = outcome.summary.slice(0, MAX_SUMMARY_CHARS);
    return { ...request };
  });
}

/** Remove a request, e.g. when the Linear delegation that should start it failed. */
export async function deleteReviewRequest(id: string, filePath: string): Promise<void> {
  await withStore(filePath, (store) => {
    delete store.requests[id];
  });
}

/**
 * Lock-free read of the active (pending or running) request for an issue. Used
 * by delegate routing on every profile, so it must stay cheap and never throw.
 */
export function findActiveIssueReviewRequest(
  issueId: string,
  filePath: string,
): ReviewRequest | undefined {
  const now = Date.now();
  return Object.values(readStoreSync(filePath).requests).find((request) => {
    if (request.issueId !== issueId || !isActive(request)) return false;
    if (request.status !== "running") return true;
    const claimedAt = Date.parse(request.claimedAt ?? request.requestedAt);
    return !Number.isFinite(claimedAt) || now - claimedAt <= REVIEW_REQUEST_TIMEOUT_MS;
  });
}

/** Look up a request by id, or the newest one for a PR or issue. */
export function findReviewRequest(
  query: { requestId?: string; prUrl?: string; issueId?: string },
  filePath: string,
): ReviewRequest | undefined {
  const requests = Object.values(readStoreSync(filePath).requests);
  if (query.requestId) return requests.find((request) => request.id === query.requestId);
  const key = query.prUrl ? normalizePullRequestUrl(query.prUrl) : undefined;
  return requests
    .filter((request) =>
      (query.issueId && request.issueId === query.issueId) ||
      (key && request.prUrl && normalizePullRequestUrl(request.prUrl) === key))
    .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))
    .at(-1);
}
