import { getGitHubAppToken } from "./github-app-auth.js";

/** One normalized GitHub check/status attached to the PR head. */
export interface PullRequestCheck {
  name: string;
  status: string;
  conclusion?: string | null;
}

/** GitHub state needed to decide whether an automated review is technically valid. */
export interface PullRequestReadinessSnapshot {
  url: string;
  state: string;
  isDraft: boolean;
  mergeable: string;
  mergeStateStatus: string;
  checks: PullRequestCheck[];
  unresolvedReviewerThreads: number;
  unresolvedExternalThreads: number;
  externalChangesRequestedBy: string[];
}

/** Deterministic technical-readiness result supplied to and enforced around code review. */
export interface PullRequestMergeReadiness {
  snapshot: PullRequestReadinessSnapshot;
  /** Findings enforced only after the substantive code review has completed. */
  blockers: string[];
  /** Checks that are still running; these are context and never delay code review. */
  pendingChecks: string[];
  context: string;
}

const PASSING_CHECK_CONCLUSIONS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const PENDING_CHECK_STATES = new Set([
  "EXPECTED",
  "IN_PROGRESS",
  "PENDING",
  "QUEUED",
  "REQUESTED",
  "WAITING",
]);

/** Present one check without exposing provider-specific status field names. */
function describeCheck(check: PullRequestCheck): string {
  const status = check.status.toUpperCase();
  const conclusion = check.conclusion?.toUpperCase() ?? "";
  const result = conclusion || status;
  if (PASSING_CHECK_CONCLUSIONS.has(result)) return `${check.name}: passed`;
  if (PENDING_CHECK_STATES.has(status)) return `${check.name}: running`;
  return `${check.name}: ${result.toLowerCase().replaceAll("_", " ") || "unknown"}`;
}

/**
 * Evaluate final merge-gate findings in a GitHub PR snapshot. These findings
 * never replace or postpone the substantive code review. Other people's
 * approvals, change requests, and unresolved threads are deliberately context:
 * LilReviewer must inspect that feedback but issue its own verdict.
 * @param snapshot - normalized GitHub pull-request state
 * @returns final-gate findings plus a concise evidence block for the reviewer prompt
 */
export function evaluatePullRequestMergeReadiness(
  snapshot: PullRequestReadinessSnapshot,
): PullRequestMergeReadiness {
  const blockers: string[] = [];
  const pendingChecks: string[] = [];
  const add = (message: string): void => {
    if (!blockers.includes(message)) blockers.push(message);
  };
  const state = snapshot.state.toUpperCase();
  const mergeable = snapshot.mergeable.toUpperCase();
  const mergeState = snapshot.mergeStateStatus.toUpperCase();

  if (state !== "OPEN") add("Pull request is not open");
  if (snapshot.isDraft || mergeState === "DRAFT") add("Pull request is still a draft");
  if (mergeable === "CONFLICTING" || mergeState === "DIRTY") {
    add("Pull request has merge conflicts with its base branch");
  } else if (mergeable === "UNKNOWN") {
    add("Mergeability has not been determined yet");
  }
  if (mergeState === "BEHIND") add("Pull request branch must be updated from its base branch");

  for (const check of snapshot.checks) {
    const status = check.status.toUpperCase();
    const conclusion = check.conclusion?.toUpperCase() ?? "";
    const result = conclusion || status;
    if (PENDING_CHECK_STATES.has(status)) {
      pendingChecks.push(`check ${check.name} is ${status.toLowerCase() || "pending"}`);
    } else if (!PASSING_CHECK_CONCLUSIONS.has(result)) {
      add(`Check ${check.name} ${result ? `finished with ${result.toLowerCase().replaceAll("_", " ")}` : "has no result"}`);
    }
  }

  if (mergeState === "UNKNOWN") add("Mergeability has not been determined yet");

  const checks = snapshot.checks.length
    ? snapshot.checks.map(describeCheck).join(", ")
    : "none reported";
  const externalFeedback = [
    snapshot.unresolvedExternalThreads > 0
      ? `${snapshot.unresolvedExternalThreads} unresolved thread${snapshot.unresolvedExternalThreads === 1 ? "" : "s"}`
      : "no unresolved threads",
    snapshot.externalChangesRequestedBy.length
      ? `requested changes from ${snapshot.externalChangesRequestedBy.join(", ")}`
      : "no outstanding change requests",
  ].join("; ");
  const context = [
    `Pull request review context for ${snapshot.url}:`,
    `- Pull request: ${state === "OPEN" ? "open" : "not open"}${snapshot.isDraft ? " and still a draft" : " and ready for review"}`,
    `- Merge conflicts: ${mergeable === "CONFLICTING" || mergeState === "DIRTY" ? "present" : mergeable === "UNKNOWN" || mergeState === "UNKNOWN" ? "not determined yet" : "none detected"}`,
    `- Base branch: ${mergeState === "BEHIND" ? "must be updated" : "no required update detected"}`,
    `- Automated checks: ${checks}`,
    `- LilReviewer conversations awaiting verification: ${snapshot.unresolvedReviewerThreads}`,
    `- Other reviewer feedback to inspect: ${externalFeedback}. This is context only; verify it against the current code, but do not require another reviewer to approve or resolve it before issuing your own verdict.`,
    pendingChecks.length
      ? `- Checks still running:\n${pendingChecks.map((check) => `  - ${check}`).join("\n")}`
      : "- Checks still running: none",
    blockers.length
      ? `- Final merge-gate findings (consider only after completing the code review):\n${blockers.map((blocker) => `  - ${blocker}`).join("\n")}`
      : "- Final merge-gate findings: none",
  ].join("\n");
  return { snapshot, blockers, pendingChecks, context };
}

/**
 * Read live PR merge state with the reviewer App's read-only installation token.
 * @param repository - canonical `owner/repo` identity
 * @param pullRequestNumber - GitHub pull request number
 * @param pluginConfig - OpenClaw plugin configuration
 * @returns normalized and evaluated merge readiness
 */
export async function inspectPullRequestMergeReadiness(
  repository: string,
  pullRequestNumber: number,
  pluginConfig?: Record<string, unknown>,
): Promise<PullRequestMergeReadiness> {
  const [owner, repo] = repository.split("/");
  if (!owner || !repo || !Number.isInteger(pullRequestNumber) || pullRequestNumber < 1) {
    throw new Error(`invalid pull request target ${repository}#${pullRequestNumber}`);
  }
  const token = await getGitHubAppToken("reviewer", repository, pluginConfig);
  const query = `query($owner: String!, $repo: String!, $number: Int!) {
    viewer { login }
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        url state isDraft mergeable mergeStateStatus
        reviews(last: 100) {
          pageInfo { hasPreviousPage }
          nodes { state submittedAt author { login } }
        }
        reviewThreads(first: 100) {
          pageInfo { hasNextPage }
          nodes { isResolved comments(first: 1) { nodes { author { login } } } }
        }
        commits(last: 1) {
          nodes {
            commit {
              statusCheckRollup {
                contexts(first: 100) {
                  pageInfo { hasNextPage }
                  nodes {
                    __typename
                    ... on CheckRun { name status conclusion }
                    ... on StatusContext { context state }
                  }
                }
              }
            }
          }
        }
      }
    }
  }`;
  const response = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: JSON.stringify({ query, variables: { owner, repo, number: pullRequestNumber } }),
  });
  const payload = await response.json() as GitHubReadinessPayload;
  if (!response.ok || payload.errors?.length) {
    throw new Error(
      `GitHub PR readiness query failed (${response.status}): ${payload.errors?.map((error) => error.message).filter(Boolean).join("; ") || payload.message || "invalid response"}`,
    );
  }
  const reviewer = payload.data?.viewer?.login;
  const pullRequest = payload.data?.repository?.pullRequest;
  if (!reviewer || !pullRequest) throw new Error("GitHub PR readiness query omitted viewer or pull request data");
  if (
    pullRequest.reviews?.pageInfo?.hasPreviousPage ||
    pullRequest.reviewThreads?.pageInfo?.hasNextPage ||
    pullRequest.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.pageInfo?.hasNextPage
  ) {
    throw new Error("PR readiness exceeds a 100-item connection; refusing partial analysis");
  }

  const normalizeLogin = (login: string): string => login.toLowerCase().replace(/\[bot\]$/i, "");
  const reviewerLogin = normalizeLogin(reviewer);
  const threads = pullRequest.reviewThreads?.nodes ?? [];
  let unresolvedReviewerThreads = 0;
  let unresolvedExternalThreads = 0;
  for (const thread of threads.filter((candidate) => !candidate.isResolved)) {
    const author = thread.comments?.nodes?.[0]?.author?.login;
    if (author && normalizeLogin(author) === reviewerLogin) unresolvedReviewerThreads += 1;
    else unresolvedExternalThreads += 1;
  }

  const latestReviewByAuthor = new Map<string, { login: string; state: string; submittedAt: string }>();
  for (const review of pullRequest.reviews?.nodes ?? []) {
    const login = review.author?.login;
    if (!login) continue;
    const key = normalizeLogin(login);
    const existing = latestReviewByAuthor.get(key);
    if (!existing || review.submittedAt > existing.submittedAt) {
      latestReviewByAuthor.set(key, { login, state: review.state, submittedAt: review.submittedAt });
    }
  }
  const externalChangesRequestedBy = [...latestReviewByAuthor.entries()]
    .filter(([login, review]) => login !== reviewerLogin && review.state.toUpperCase() === "CHANGES_REQUESTED")
    .map(([, review]) => review.login)
    .sort((a, b) => a.localeCompare(b));

  const checks: PullRequestCheck[] = [];
  for (const check of pullRequest.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? []) {
    if (check.__typename === "CheckRun") {
      checks.push({ name: check.name ?? "unnamed check", status: check.status ?? "UNKNOWN", conclusion: check.conclusion });
    } else if (check.__typename === "StatusContext") {
      checks.push({ name: check.context ?? "unnamed status", status: check.state ?? "UNKNOWN", conclusion: check.state });
    }
  }
  return evaluatePullRequestMergeReadiness({
    url: pullRequest.url,
    state: pullRequest.state,
    isDraft: pullRequest.isDraft,
    mergeable: pullRequest.mergeable,
    mergeStateStatus: pullRequest.mergeStateStatus,
    checks,
    unresolvedReviewerThreads,
    unresolvedExternalThreads,
    externalChangesRequestedBy,
  });
}

interface GitHubReadinessPayload {
  data?: {
    viewer?: { login?: string };
    repository?: {
      pullRequest?: {
        url: string;
        state: string;
        isDraft: boolean;
        mergeable: string;
        mergeStateStatus: string;
        reviews?: {
          pageInfo?: { hasPreviousPage?: boolean };
          nodes?: Array<{
            state: string;
            submittedAt: string;
            author?: { login?: string } | null;
          }>;
        };
        reviewThreads?: {
          pageInfo?: { hasNextPage?: boolean };
          nodes?: Array<{
            isResolved: boolean;
            comments?: { nodes?: Array<{ author?: { login?: string } | null }> };
          }>;
        };
        commits?: {
          nodes?: Array<{
            commit?: {
              statusCheckRollup?: {
                contexts?: {
                  pageInfo?: { hasNextPage?: boolean };
                  nodes?: Array<{
                    __typename: string;
                    name?: string | null;
                    status?: string | null;
                    conclusion?: string | null;
                    context?: string | null;
                    state?: string | null;
                  }>;
                };
              } | null;
            };
          }>;
        };
      } | null;
    };
  };
  errors?: Array<{ message?: string }>;
  message?: string;
}
