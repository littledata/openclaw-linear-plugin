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
export const REVIEW_REQUEST_TIMEOUT_MS = 2 * 60 * 60_000;
const FINISHED_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const MAX_INSTRUCTION_CHARS = 4_000;
const MAX_SUMMARY_CHARS = 2_000;
/** Read the `reviewRequests` plugin config block. */
export function reviewRequestsConfig(pluginConfig) {
    const raw = pluginConfig?.reviewRequests;
    return raw && typeof raw === "object" ? raw : {};
}
/** Resolve the shared mailbox path. Every profile must resolve the same file. */
export function resolveReviewRequestMailboxPath(configPath) {
    if (!configPath)
        return join(homedir(), ".openclaw", "linear-review-requests.json");
    if (configPath.startsWith("~/"))
        return join(homedir(), configPath.slice(2));
    return configPath;
}
/** Mailbox path for a profile's plugin config. */
export function reviewRequestMailboxPath(pluginConfig) {
    return resolveReviewRequestMailboxPath(reviewRequestsConfig(pluginConfig).mailboxPath);
}
/** Canonical form used to detect duplicate requests for one PR. */
export function normalizePullRequestUrl(url) {
    const match = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)\/?$/i.exec(url.trim());
    if (!match)
        return url.trim();
    return `https://github.com/${match[1]}/${match[2].replace(/\.git$/i, "")}/pull/${match[3]}`.toLowerCase();
}
function isActive(request) {
    return request.status === "pending" || request.status === "running";
}
function emptyStore() {
    return { version: 1, requests: {} };
}
function parseStore(text) {
    try {
        const parsed = JSON.parse(text);
        return {
            version: 1,
            requests: parsed.requests && typeof parsed.requests === "object" ? parsed.requests : {},
        };
    }
    catch {
        return emptyStore();
    }
}
function readStoreSync(filePath) {
    if (!existsSync(filePath))
        return emptyStore();
    try {
        return parseStore(readFileSync(filePath, "utf8"));
    }
    catch {
        return emptyStore();
    }
}
/** Expire abandoned claims and drop finished requests older than a week. */
function housekeep(store, now) {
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
async function withStore(filePath, mutate) {
    await fs.mkdir(dirname(filePath), { recursive: true });
    await acquireLock(filePath);
    try {
        let store = emptyStore();
        try {
            store = parseStore(await fs.readFile(filePath, "utf8"));
        }
        catch (err) {
            if (err?.code !== "ENOENT")
                throw err;
        }
        const now = Date.now();
        housekeep(store, now);
        const result = mutate(store, now);
        const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
        await fs.writeFile(tempPath, `${JSON.stringify(store, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
        await fs.rename(tempPath, filePath);
        return result;
    }
    finally {
        await releaseLock(filePath);
    }
}
export class ReviewRequestConflictError extends Error {
    existing;
    constructor(message, existing) {
        super(message);
        this.existing = existing;
        this.name = "ReviewRequestConflictError";
    }
}
function buildRequest(input, now, status) {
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
export async function enqueuePullRequestReview(input, filePath) {
    return withStore(filePath, (store, now) => {
        const key = normalizePullRequestUrl(input.prUrl);
        const existing = Object.values(store.requests).find((request) => !request.issueId && isActive(request) && request.prUrl &&
            normalizePullRequestUrl(request.prUrl) === key);
        if (existing) {
            throw new ReviewRequestConflictError(`A review of ${input.prUrl} is already ${existing.status} (request ${existing.id}).`, existing);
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
export async function saveIssueReviewRequest(input, filePath, options = {}) {
    return withStore(filePath, (store, now) => {
        for (const [id, request] of Object.entries(store.requests)) {
            if (request.issueId !== input.issueId || !isActive(request))
                continue;
            if (request.status === "running") {
                throw new ReviewRequestConflictError(`A review of ${input.issueIdentifier ?? input.issueId} is already running (request ${request.id}).`, request);
            }
            delete store.requests[id];
        }
        const request = buildRequest(input, now, options.claim ? "running" : "pending");
        store.requests[request.id] = request;
        return request;
    });
}
/** Claim the pending hand-off for an issue (pending → running). */
export async function claimIssueReviewRequest(issueId, filePath) {
    return withStore(filePath, (store, now) => {
        const request = Object.values(store.requests)
            .filter((candidate) => candidate.issueId === issueId && candidate.status === "pending")
            .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))
            .at(-1);
        if (!request)
            return undefined;
        request.status = "running";
        request.claimedAt = new Date(now).toISOString();
        return { ...request };
    });
}
/** Claim the oldest pending pull-request-only request (pending → running). */
export async function claimNextPullRequestReview(filePath) {
    return withStore(filePath, (store, now) => {
        const request = Object.values(store.requests)
            .filter((candidate) => !candidate.issueId && candidate.status === "pending")
            .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))[0];
        if (!request)
            return undefined;
        request.status = "running";
        request.claimedAt = new Date(now).toISOString();
        return { ...request };
    });
}
/** Record the outcome of a claimed request. */
export async function finishReviewRequest(id, outcome, filePath) {
    return withStore(filePath, (store, now) => {
        const request = store.requests[id];
        if (!request)
            return undefined;
        request.status = outcome.status;
        request.finishedAt = new Date(now).toISOString();
        if (outcome.securityVerdict)
            request.securityVerdict = outcome.securityVerdict.slice(0, 500);
        if (outcome.reviewVerdict)
            request.reviewVerdict = outcome.reviewVerdict.slice(0, 500);
        if (outcome.summary)
            request.summary = outcome.summary.slice(0, MAX_SUMMARY_CHARS);
        return { ...request };
    });
}
/** Remove a request, e.g. when the Linear delegation that should start it failed. */
export async function deleteReviewRequest(id, filePath) {
    await withStore(filePath, (store) => {
        delete store.requests[id];
    });
}
/**
 * Lock-free read of the active (pending or running) request for an issue. Used
 * by delegate routing on every profile, so it must stay cheap and never throw.
 */
export function findActiveIssueReviewRequest(issueId, filePath) {
    const now = Date.now();
    return Object.values(readStoreSync(filePath).requests).find((request) => {
        if (request.issueId !== issueId || !isActive(request))
            return false;
        if (request.status !== "running")
            return true;
        const claimedAt = Date.parse(request.claimedAt ?? request.requestedAt);
        return !Number.isFinite(claimedAt) || now - claimedAt <= REVIEW_REQUEST_TIMEOUT_MS;
    });
}
/** Look up a request by id, or the newest one for a PR or issue. */
export function findReviewRequest(query, filePath) {
    const requests = Object.values(readStoreSync(filePath).requests);
    if (query.requestId)
        return requests.find((request) => request.id === query.requestId);
    const key = query.prUrl ? normalizePullRequestUrl(query.prUrl) : undefined;
    return requests
        .filter((request) => (query.issueId && request.issueId === query.issueId) ||
        (key && request.prUrl && normalizePullRequestUrl(request.prUrl) === key))
        .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))
        .at(-1);
}
