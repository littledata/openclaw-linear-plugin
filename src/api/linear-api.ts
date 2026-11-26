import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { refreshLinearToken } from "./auth.js";
import { withResilience } from "../infra/resilience.js";
import {
  enqueueAgentSessionActivity,
  markAgentSessionComplete,
  resumeAgentSession,
} from "./agent-session-lifecycle.js";

export const LINEAR_GRAPHQL_URL = "https://api.linear.app/graphql";
/**
 * Path to the OpenClaw auth-profile store holding the Linear OAuth token.
 *
 * `homedir()` resolves to `$HOME` (`/root`), which is shared across gateway
 * profiles — so a non-default profile (e.g. the coding gateway running as a
 * distinct Linear app) would otherwise read the DEFAULT profile's token and
 * mis-identify itself. Honor an explicit `LINEAR_AUTH_PROFILES_PATH` override
 * so each profile can point at its own store; fall back to `~/.openclaw`.
 */
export const AUTH_PROFILES_PATH =
  process.env.LINEAR_AUTH_PROFILES_PATH ??
  join(homedir(), ".openclaw", "auth-profiles.json");

export type ActivityContent =
  | { type: "thought"; body: string }
  | { type: "action"; action: string; parameter?: string; result?: string }
  | { type: "response"; body: string }
  | { type: "elicitation"; body: string }
  | { type: "error"; body: string };

/** Activity content returned by Linear, including user prompts (read-only). */
export type AgentActivityContent = ActivityContent | { type: "prompt"; body: string };

/**
 * Optional Linear agent "signal" attached to an activity. Siblings of `content`
 * in AgentActivityCreateInput. A `select` signal renders the elicitation body
 * with clickable options; the chosen option's `value` comes back as a regular
 * `prompt` activity (the same webhook path a typed reply uses).
 * See https://linear.app/developers/agent-signals
 */
export interface ActivityEmitOptions {
  signal?: "select" | "stop" | "auth";
  signalMetadata?: { options?: Array<{ label?: string; value: string }> };
  /** Transient activity removed by Linear when the next activity arrives. */
  ephemeral?: boolean;
  /** Internal: allow the terminal response through a completed-session fence. */
  allowWhenComplete?: boolean;
}

export interface ExternalUrl {
  label: string;
  url: string;
}

export interface LinearPullRequest {
  url: string;
  title?: string | null;
  sourceBranch?: string | null;
  targetBranch?: string | null;
  status?: string | null;
}

export interface LinearIssueDetails {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  estimate: number | null;
  priority: number;
  state: { id: string; name: string; type: string };
  creator: { name: string; email: string | null } | null;
  assignee: { name: string } | null;
  delegate: { id: string; name: string } | null;
  labels: { nodes: Array<{ id: string; name: string }> };
  team: { id: string; key: string; name: string; issueEstimationType: string };
  comments: { nodes: Array<{ body: string; user: { name: string } | null; createdAt: string }> };
  project: { id: string; name: string } | null;
  parent: { id: string; identifier: string } | null;
  relations: { nodes: Array<{ type: string; relatedIssue: { id: string; identifier: string; title: string } }> };
  attachments: { nodes: Array<{ id: string; url: string; title: string; sourceType: string | null; metadata: unknown }> };
  needs: { nodes: Array<{
    id: string;
    body: string | null;
    content: string | null;
    url: string | null;
    customer: { id: string; name: string; domains: string[] } | null;
    attachment: { id: string; url: string; title: string; sourceType: string | null; metadata: unknown } | null;
  }> };
  syncedWith: { service: string } | null;
  asksRequester: { name: string; email: string | null } | null;
  asksExternalUserRequester: { name: string; email: string | null } | null;
}

/** Convert Linear's JSON Agent Plan payload into readable context text. */
export function formatAgentPlan(plan: unknown): string | null {
  if (typeof plan === "string") return plan.trim() || null;
  if (Array.isArray(plan)) {
    const lines = plan
      .filter((step): step is Record<string, unknown> => !!step && typeof step === "object")
      .map((step) => {
        const content = typeof step.content === "string" ? step.content.trim() : "";
        const status = typeof step.status === "string" ? step.status : "";
        return content ? `- ${status ? `[${status}] ` : ""}${content}` : "";
      })
      .filter(Boolean);
    return lines.length ? lines.join("\n") : null;
  }
  if (plan && typeof plan === "object") {
    try {
      return JSON.stringify(plan);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Resolve a Linear access token from multiple sources in priority order:
 * 1. pluginConfig.accessToken (static config)
 * 2. LINEAR_ACCESS_TOKEN env var
 * 3. Auth profile store (~/.openclaw/auth-profiles.json) — from OAuth flow
 */
export function resolveLinearToken(pluginConfig?: Record<string, unknown>): {
  accessToken: string | null;
  refreshToken?: string;
  expiresAt?: number;
  source: "config" | "env" | "profile" | "none";
} {
  // 1. Static config
  const fromConfig = pluginConfig?.accessToken;
  if (typeof fromConfig === "string" && fromConfig) {
    return { accessToken: fromConfig, source: "config" };
  }

  // 2. Auth profile store (from OAuth flow) — OAuth tokens carry
  //    app:assignable/app:mentionable scopes needed for Agent Sessions.
  //    Token refresh is handled by the 6-hour proactive timer; if it's
  //    expired here, fail loudly so we know the refresh is broken.
  try {
    const raw = readFileSync(AUTH_PROFILES_PATH, "utf8");
    const store = JSON.parse(raw);
    const profile = store?.profiles?.["linear:default"];
    if (profile?.accessToken || profile?.access) {
      return {
        accessToken: profile.accessToken ?? profile.access,
        refreshToken: profile.refreshToken ?? profile.refresh,
        expiresAt: profile.expiresAt ?? profile.expires,
        source: "profile",
      };
    }
  } catch {
    // Profile store doesn't exist or is unreadable
  }

  // 3. Env var fallback
  const fromEnv = process.env.LINEAR_ACCESS_TOKEN ?? process.env.LINEAR_API_KEY;
  if (fromEnv) {
    return { accessToken: fromEnv, source: "env" };
  }

  return { accessToken: null, source: "none" };
}

export class LinearAgentApi {
  private accessToken: string;
  private refreshToken?: string;
  private expiresAt?: number;
  private clientId?: string;
  private clientSecret?: string;
  private viewerId?: string;

  constructor(
    accessToken: string,
    opts?: {
      refreshToken?: string;
      expiresAt?: number;
      clientId?: string;
      clientSecret?: string;
    },
  ) {
    this.accessToken = accessToken;
    this.refreshToken = opts?.refreshToken;
    this.expiresAt = opts?.expiresAt;
    this.clientId = opts?.clientId;
    this.clientSecret = opts?.clientSecret;
  }

  async getViewerId(): Promise<string | null> {
    if (this.viewerId) return this.viewerId;
    try {
      const data = await this.gql<{ viewer: { id: string } }>(
        `query { viewer { id } }`,
      );
      this.viewerId = data.viewer.id;
      return this.viewerId;
    } catch {
      return null;
    }
  }

  /** Refresh the token if it's expired (or about to expire in 60s) */
  private async ensureValidToken(): Promise<void> {
    if (!this.refreshToken || !this.clientId || !this.clientSecret) return;
    if (!this.expiresAt) return;

    const bufferMs = 60_000; // refresh 60s before expiry
    if (Date.now() < this.expiresAt - bufferMs) return;

    const result = await refreshLinearToken(this.clientId, this.clientSecret, this.refreshToken);
    this.accessToken = result.access_token;
    if (result.refresh_token) this.refreshToken = result.refresh_token;
    this.expiresAt = Date.now() + result.expires_in * 1000;

    // Persist refreshed token back to auth profile store
    this.persistToken();
  }

  private persistToken(): void {
    try {
      const raw = readFileSync(AUTH_PROFILES_PATH, "utf8");
      const store = JSON.parse(raw);
      if (store.profiles?.["linear:default"]) {
        store.profiles["linear:default"].accessToken = this.accessToken;
        store.profiles["linear:default"].access = this.accessToken;
        if (this.refreshToken) {
          store.profiles["linear:default"].refreshToken = this.refreshToken;
          store.profiles["linear:default"].refresh = this.refreshToken;
        }
        if (this.expiresAt) {
          store.profiles["linear:default"].expiresAt = this.expiresAt;
          store.profiles["linear:default"].expires = this.expiresAt;
        }
        writeFileSync(AUTH_PROFILES_PATH, JSON.stringify(store, null, 2), "utf8");
      }
    } catch {
      // Best-effort persistence
    }
  }

  private authHeader(): string {
    // OAuth tokens (which have a refreshToken) require Bearer prefix;
    // personal API keys do not.
    return this.refreshToken ? `Bearer ${this.accessToken}` : this.accessToken;
  }

  private async gql<T = unknown>(
    query: string,
    variables?: Record<string, unknown>,
    extraHeaders?: Record<string, string>,
  ): Promise<T> {
    await this.ensureValidToken();

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: this.authHeader(),
      ...extraHeaders,
    };

    const res = await withResilience(() =>
      fetch(LINEAR_GRAPHQL_URL, {
        method: "POST",
        headers,
        body: JSON.stringify({ query, variables }),
      }),
    );

    // If 401, try refreshing token once (outside resilience — own retry semantics)
    if (res.status === 401 && this.refreshToken && this.clientId && this.clientSecret) {
      this.expiresAt = 0; // force refresh
      await this.ensureValidToken();

      const retryHeaders: Record<string, string> = {
        "Content-Type": "application/json",
        Authorization: this.authHeader(),
        ...extraHeaders,
      };

      const retryRes = await fetch(LINEAR_GRAPHQL_URL, {
        method: "POST",
        headers: retryHeaders,
        body: JSON.stringify({ query, variables }),
      });

      if (!retryRes.ok) {
        const text = await retryRes.text();
        throw new Error(`Linear API authentication failed (${retryRes.status}). Your token may have expired. Run: openclaw openclaw-linear auth`);
      }

      const payload = await retryRes.json();
      if (payload.errors?.length && !payload.data) {
        throw new Error(`Linear GraphQL: ${JSON.stringify(payload.errors)}`);
      }
      return payload.data as T;
    }

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Linear API ${res.status}: ${text}`);
    }

    const payload = await res.json();
    if (payload.errors?.length && !payload.data) {
      throw new Error(`Linear GraphQL: ${JSON.stringify(payload.errors)}`);
    }

    return payload.data as T;
  }

  /**
   * Emit an agent activity into a session. Optionally attach a Linear signal
   * (e.g. `select`) with metadata so an elicitation renders clickable options.
   * If the server rejects the signal fields (Agent APIs are a Developer Preview
   * and may drift), retries once with content only so the prompt still reaches
   * the user as free text.
   * @param agentSessionId - the target agent session id
   * @param content - the activity content (thought/action/response/elicitation/error)
   * @param opts - optional signal + signalMetadata (siblings of content in the API)
   */
  async emitActivity(
    agentSessionId: string,
    content: ActivityContent,
    opts?: ActivityEmitOptions,
  ): Promise<void> {
    return enqueueAgentSessionActivity(
      agentSessionId,
      opts?.allowWhenComplete === true,
      () => this.emitActivityNow(agentSessionId, content, opts),
    );
  }

  /**
   * Mark a Linear Agent Session complete with a final response. Linear derives
   * the visible `complete` state from this terminal activity.
   * @param agentSessionId - target Linear Agent Session id
   * @param body - final stopped-state message shown to the user
   */
  async completeSession(agentSessionId: string, body: string): Promise<void> {
    markAgentSessionComplete(agentSessionId);
    await this.emitActivity(
      agentSessionId,
      { type: "response", body },
      { allowWhenComplete: true },
    );
  }

  /**
   * Reopen a completed Linear Agent Session for a user continuation prompt.
   * @param agentSessionId - target Linear Agent Session id
   */
  resumeSession(agentSessionId: string): void {
    resumeAgentSession(agentSessionId);
  }

  private async emitActivityNow(
    agentSessionId: string,
    content: ActivityContent,
    opts?: ActivityEmitOptions,
  ): Promise<void> {
    const mutation = `mutation AgentActivityCreate($input: AgentActivityCreateInput!) {
        agentActivityCreate(input: $input) {
          success
        }
      }`;
    const input: Record<string, unknown> = { agentSessionId, content };
    if (opts?.signal) input.signal = opts.signal;
    if (opts?.signalMetadata) input.signalMetadata = opts.signalMetadata;
    if (opts?.ephemeral !== undefined) input.ephemeral = opts.ephemeral;

    if (input.signal || input.signalMetadata) {
      try {
        await this.gql(mutation, { input });
        return;
      } catch {
        // Signal fields fell over — retry with a plain activity below.
      }
      await this.gql(mutation, {
        input: {
          agentSessionId,
          content,
          ...(opts?.ephemeral !== undefined ? { ephemeral: opts.ephemeral } : {}),
        },
      });
      return;
    }
    await this.gql(mutation, { input });
  }

  async updateSession(
    agentSessionId: string,
    input: {
      externalUrls?: ExternalUrl[];
      addedExternalUrls?: ExternalUrl[];
      // Linear's `plan` is a JSONObject scalar; it accepts the flat step array
      // directly — `{ content, status }[]`, full replacement each call.
      plan?: Array<{ content: string; status: string }>;
    },
  ): Promise<void> {
    await this.gql(
      `mutation AgentSessionUpdate($id: String!, $input: AgentSessionUpdateInput!) {
        agentSessionUpdate(id: $id, input: $input) {
          success
        }
      }`,
      { id: agentSessionId, input },
    );
  }

  async createReaction(commentId: string, emoji: string): Promise<boolean> {
    try {
      const data = await this.gql<{
        reactionCreate: { success: boolean };
      }>(
        `mutation ReactionCreate($input: ReactionCreateInput!) {
          reactionCreate(input: $input) {
            success
          }
        }`,
        { input: { commentId, emoji } },
      );
      return data.reactionCreate.success;
    } catch {
      return false;
    }
  }

  async createSessionOnIssue(issueId: string): Promise<{
    sessionId: string | null;
    url?: string | null;
    error?: string;
  }> {
    try {
      const data = await this.gql<{
        agentSessionCreateOnIssue: {
          success: boolean;
          agentSession?: { id: string; url?: string | null };
        };
      }>(
        `mutation AgentSessionCreateOnIssue($input: AgentSessionCreateOnIssue!) {
          agentSessionCreateOnIssue(input: $input) {
            success
            agentSession { id url }
          }
        }`,
        { input: { issueId } },
      );
      const id = data.agentSessionCreateOnIssue.agentSession?.id ?? null;
      if (!id) return { sessionId: null, error: `success=${data.agentSessionCreateOnIssue.success} but no session ID` };
      return { sessionId: id, url: data.agentSessionCreateOnIssue.agentSession?.url ?? null };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { sessionId: null, error: msg };
    }
  }

  async createComment(
    issueId: string,
    body: string,
    opts?: {
      createAsUser?: string;
      displayIconUrl?: string;
      createOnSyncedSlackThread?: boolean;
    },
  ): Promise<string> {
    const input: Record<string, unknown> = { issueId, body };
    if (opts?.createAsUser) input.createAsUser = opts.createAsUser;
    if (opts?.displayIconUrl) input.displayIconUrl = opts.displayIconUrl;
    if (opts?.createOnSyncedSlackThread) input.createOnSyncedSlackThread = true;

    const data = await this.gql<{
      commentCreate: { success: boolean; comment: { id: string } };
    }>(
      `mutation CommentCreate($input: CommentCreateInput!) {
        commentCreate(input: $input) {
          success
          comment { id }
        }
      }`,
      { input },
    );
    return data.commentCreate.comment.id;
  }

  async getIssueDetails(issueId: string): Promise<LinearIssueDetails> {
    const data = await this.gql<{ issue: unknown }>(
      `query Issue($id: String!) {
        issue(id: $id) {
          id
          identifier
          title
          description
          estimate
          priority
          state { id name type }
          creator { name email }
          assignee { name }
          delegate { id name }
          labels { nodes { id name } }
          team { id key name issueEstimationType }
          comments(last: 10) {
            nodes {
              body
              user { name }
              createdAt
            }
          }
          project { id name }
          parent { id identifier }
          relations { nodes { type relatedIssue { id identifier title } } }
          attachments(first: 50) { nodes { id url title sourceType metadata } }
          needs(first: 50) {
            nodes {
              id
              body
              content
              url
              customer { id name domains }
              attachment { id url title sourceType metadata }
            }
          }
          syncedWith { service }
          asksRequester { name email }
          asksExternalUserRequester { name email }
        }
      }`,
      { id: issueId },
    );
    return data.issue as any;
  }

  async updateIssue(issueId: string, input: {
    description?: string;
    estimate?: number;
    labelIds?: string[];
    stateId?: string;
    priority?: number;
    delegateId?: string | null;
  }): Promise<boolean> {
    const data = await this.gql<{
      issueUpdate: { success: boolean };
    }>(
      `mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) {
        issueUpdate(id: $id, input: $input) {
          success
        }
      }`,
      { id: issueId, input },
    );
    return data.issueUpdate.success;
  }

  async getTeamLabels(teamId: string): Promise<Array<{ id: string; name: string }>> {
    const data = await this.gql<{ team: { labels: { nodes: Array<{ id: string; name: string }> } } }>(
      `query TeamLabels($id: String!) {
        team(id: $id) {
          labels { nodes { id name } }
        }
      }`,
      { id: teamId },
    );
    return data.team.labels.nodes;
  }

  async getTeams(): Promise<Array<{ id: string; name: string; key: string }>> {
    const data = await this.gql<{
      teams: { nodes: Array<{ id: string; name: string; key: string }> };
    }>(
      `query { teams { nodes { id name key } } }`,
    );
    return data.teams.nodes;
  }

  async createLabel(
    teamId: string,
    name: string,
    opts?: { color?: string; description?: string },
  ): Promise<{ id: string; name: string }> {
    const input: Record<string, string> = { teamId, name };
    if (opts?.color) input.color = opts.color;
    if (opts?.description) input.description = opts.description;

    const data = await this.gql<{
      issueLabelCreate: { success: boolean; issueLabel: { id: string; name: string } };
    }>(
      `mutation CreateLabel($input: IssueLabelCreateInput!) {
        issueLabelCreate(input: $input) {
          success
          issueLabel { id name }
        }
      }`,
      { input },
    );

    if (!data.issueLabelCreate.success) {
      throw new Error(`Failed to create label "${name}"`);
    }
    return data.issueLabelCreate.issueLabel;
  }

  // ---------------------------------------------------------------------------
  // Planning methods
  // ---------------------------------------------------------------------------

  async createIssue(input: {
    teamId: string;
    title: string;
    description?: string;
    projectId?: string;
    parentId?: string;
    priority?: number;
    estimate?: number;
    labelIds?: string[];
    stateId?: string;
    assigneeId?: string;
  }): Promise<{ id: string; identifier: string }> {
    // Sub-issues require the GraphQL-Features header
    const extra = input.parentId ? { "GraphQL-Features": "sub_issues" } : undefined;
    const data = await this.gql<{
      issueCreate: { success: boolean; issue: { id: string; identifier: string } };
    }>(
      `mutation IssueCreate($input: IssueCreateInput!) {
        issueCreate(input: $input) {
          success
          issue { id identifier }
        }
      }`,
      { input },
      extra,
    );
    return data.issueCreate.issue;
  }

  async createIssueRelation(input: {
    issueId: string;
    relatedIssueId: string;
    type: "blocks" | "blocked_by" | "related" | "duplicate";
  }): Promise<{ id: string }> {
    const data = await this.gql<{
      issueRelationCreate: { success: boolean; issueRelation: { id: string } };
    }>(
      `mutation IssueRelationCreate($input: IssueRelationCreateInput!) {
        issueRelationCreate(input: $input) {
          success
          issueRelation { id }
        }
      }`,
      { input },
    );
    return data.issueRelationCreate.issueRelation;
  }

  async getProject(projectId: string): Promise<{
    id: string;
    name: string;
    description: string;
    state: string;
    teams: { nodes: Array<{ id: string; name: string }> };
  }> {
    const data = await this.gql<{ project: unknown }>(
      `query Project($id: String!) {
        project(id: $id) {
          id
          name
          description
          state
          teams { nodes { id name } }
        }
      }`,
      { id: projectId },
    );
    return data.project as any;
  }

  async getProjectIssues(projectId: string): Promise<Array<{
    id: string;
    identifier: string;
    title: string;
    description: string | null;
    estimate: number | null;
    priority: number;
    state: { name: string; type: string };
    parent: { id: string; identifier: string } | null;
    labels: { nodes: Array<{ id: string; name: string }> };
    relations: { nodes: Array<{ type: string; relatedIssue: { id: string; identifier: string; title: string } }> };
  }>> {
    const data = await this.gql<{
      project: { issues: { nodes: unknown[] } };
    }>(
      `query ProjectIssues($id: String!) {
        project(id: $id) {
          issues {
            nodes {
              id
              identifier
              title
              description
              estimate
              priority
              state { name type }
              parent { id identifier }
              labels { nodes { id name } }
              relations { nodes { type relatedIssue { id identifier title } } }
            }
          }
        }
      }`,
      { id: projectId },
    );
    return data.project.issues.nodes as any;
  }

  /**
   * List prior agent sessions on an issue, newest first, with their per-session
   * plan/summary, PR links, and bounded activity feed. Used to hydrate a newly
   * delegated session with a compact handoff from earlier runs. Best-effort —
   * returns [] if the query fails (schema drift / permissions).
   * @param issueId - the Linear issue id
   * @param opts - optional { activityLimit } cap on activities per session (default 60)
   * @returns prior sessions, newest first
   */
  async listAgentSessions(
    issueId: string,
    opts?: { activityLimit?: number },
  ): Promise<Array<{
    id: string;
    createdAt: string;
    status: string | null;
    summary: string | null;
    plan: string | null;
    url: string | null;
    pullRequests: LinearPullRequest[];
    activities: Array<{ createdAt: string; content: AgentActivityContent; signal: string | null }>;
  }>> {
    const activityLimit = opts?.activityLimit ?? 60;
    try {
      const data = await this.gql<{
        issue: {
          agentSessions: {
            nodes: Array<{
              id: string;
              createdAt: string;
              status: string | null;
              summary: string | null;
              plan: unknown;
              url: string | null;
              pullRequests?: { nodes: Array<{ pullRequest: LinearPullRequest }> };
              activities: {
                nodes: Array<{
                  createdAt: string;
                  content: AgentActivityContent & { __typename?: string };
                  signal: string | null;
                }>;
              };
            }>;
          };
        };
      }>(
        `query IssueAgentSessions($id: String!, $activityLimit: Int!) {
          issue(id: $id) {
            agentSessions(first: 20) {
              nodes {
                id
                createdAt
                status
                summary
                plan
                url
                pullRequests {
                  nodes {
                    pullRequest { url title sourceBranch targetBranch status }
                  }
                }
                activities(first: $activityLimit) {
                  nodes {
                    createdAt
                    signal
                    content {
                      __typename
                      ... on AgentActivityThoughtContent { type body }
                      ... on AgentActivityActionContent { type action parameter result }
                      ... on AgentActivityResponseContent { type body }
                      ... on AgentActivityPromptContent { type body }
                      ... on AgentActivityErrorContent { type body }
                      ... on AgentActivityElicitationContent { type body }
                    }
                  }
                }
              }
            }
          }
        }`,
        { id: issueId, activityLimit },
      );
      const nodes = data.issue?.agentSessions?.nodes ?? [];
      return nodes
        .map((s) => ({
          id: s.id,
          createdAt: s.createdAt,
          status: s.status ?? null,
          summary: s.summary ?? null,
          plan: formatAgentPlan(s.plan),
          url: s.url ?? null,
          pullRequests: (s.pullRequests?.nodes ?? []).map((node) => node.pullRequest).filter(Boolean),
          // Linear currently returns activity nodes newest-first. Normalize to
          // chronological order so callers can reliably use reverse() for the
          // terminal activity and slice(-N) for the newest bounded handoff.
          activities: (s.activities?.nodes ?? [])
            .map((activity) => {
              const { __typename: _typename, ...content } = activity.content;
              return { ...activity, content: content as AgentActivityContent };
            })
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
        }))
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)); // newest first
    } catch (err) {
      return [];
    }
  }

  /**
   * Fetch recent comments on an issue with author names. The durable handoff for
   * this workspace includes Apex plans, review verdicts, and user steering from
   * comments in addition to agent-session summaries. Best-effort — returns []
   * on failure.
   * @param issueId - the Linear issue id
   * @param count - how many of the most recent comments to fetch (default 60)
   * @returns comments oldest→newest with author name (null for system comments)
   */
  async getRecentComments(
    issueId: string,
    count = 60,
  ): Promise<Array<{ id: string; body: string; author: string | null; createdAt: string }>> {
    try {
      const data = await this.gql<{
        issue: {
          comments: { nodes: Array<{ id: string; body: string; createdAt: string; user: { name: string } | null }> };
        };
      }>(
        `query IssueComments($id: String!, $count: Int!) {
          issue(id: $id) {
            comments(last: $count) {
              nodes { id body createdAt user { name } }
            }
          }
        }`,
        { id: issueId, count },
      );
      return (data.issue?.comments?.nodes ?? []).map((c) => ({
        id: c.id,
        body: c.body ?? "",
        author: c.user?.name ?? null,
        createdAt: c.createdAt ?? "",
      }));
    } catch {
      return [];
    }
  }

  async getTeamStates(teamId: string): Promise<Array<{
    id: string;
    name: string;
    type: string;
  }>> {
    const data = await this.gql<{
      team: { states: { nodes: Array<{ id: string; name: string; type: string }> } };
    }>(
      `query TeamStates($id: String!) {
        team(id: $id) {
          states { nodes { id name type } }
        }
      }`,
      { id: teamId },
    );
    return data.team.states.nodes;
  }

  async updateIssueExtended(issueId: string, input: {
    title?: string;
    description?: string;
    estimate?: number;
    labelIds?: string[];
    stateId?: string;
    priority?: number;
    projectId?: string;
    parentId?: string;
    assigneeId?: string;
    delegateId?: string | null;
    dueDate?: string;
  }): Promise<boolean> {
    const data = await this.gql<{
      issueUpdate: { success: boolean };
    }>(
      `mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) {
        issueUpdate(id: $id, input: $input) {
          success
        }
      }`,
      { id: issueId, input },
    );
    return data.issueUpdate.success;
  }

  async getAppNotifications(count: number = 5): Promise<Array<{
    id: string;
    type: string;
    createdAt: string;
    issue?: { id: string; identifier: string; title: string };
    comment?: { id: string; body: string; userId?: string };
  }>> {
    const data = await this.gql<{ notifications: { nodes: unknown[] } }>(
      `query Notifications($first: Int!) {
        notifications(first: $first, orderBy: createdAt) {
          nodes {
            id
            type
            createdAt
            ... on IssueNotification {
              issue { id identifier title }
              comment { id body }
            }
          }
        }
      }`,
      { first: count },
    );
    return data.notifications.nodes as any;
  }

  // ---------------------------------------------------------------------------
  // Webhook management
  // ---------------------------------------------------------------------------

  async listWebhooks(): Promise<Array<{
    id: string;
    label: string | null;
    url: string;
    enabled: boolean;
    resourceTypes: string[];
    allPublicTeams: boolean;
    team: { id: string; name: string } | null;
    createdAt: string;
  }>> {
    const data = await this.gql<{
      webhooks: { nodes: unknown[] };
    }>(
      `query Webhooks {
        webhooks {
          nodes {
            id
            label
            url
            enabled
            resourceTypes
            allPublicTeams
            team { id name }
            createdAt
          }
        }
      }`,
    );
    return data.webhooks.nodes as any;
  }

  async createWebhook(input: {
    url: string;
    resourceTypes: string[];
    label?: string;
    teamId?: string;
    allPublicTeams?: boolean;
    enabled?: boolean;
    secret?: string;
  }): Promise<{ id: string; enabled: boolean }> {
    const data = await this.gql<{
      webhookCreate: { success: boolean; webhook: { id: string; enabled: boolean } };
    }>(
      `mutation WebhookCreate($input: WebhookCreateInput!) {
        webhookCreate(input: $input) {
          success
          webhook { id enabled }
        }
      }`,
      { input },
    );
    return data.webhookCreate.webhook;
  }

  async updateWebhook(webhookId: string, input: {
    url?: string;
    resourceTypes?: string[];
    label?: string;
    enabled?: boolean;
  }): Promise<boolean> {
    const data = await this.gql<{
      webhookUpdate: { success: boolean };
    }>(
      `mutation WebhookUpdate($id: String!, $input: WebhookUpdateInput!) {
        webhookUpdate(id: $id, input: $input) {
          success
        }
      }`,
      { id: webhookId, input },
    );
    return data.webhookUpdate.success;
  }

  async deleteWebhook(webhookId: string): Promise<boolean> {
    const data = await this.gql<{
      webhookDelete: { success: boolean };
    }>(
      `mutation WebhookDelete($id: String!) {
        webhookDelete(id: $id) {
          success
        }
      }`,
      { id: webhookId },
    );
    return data.webhookDelete.success;
  }

  /**
   * Get repository suggestions from Linear for an issue.
   * Uses Linear's ML to rank candidate repos by relevance to the issue.
   */
  async getRepositorySuggestions(
    issueId: string,
    agentSessionId: string,
    candidates: Array<{ hostname: string; repositoryFullName: string }>,
  ): Promise<Array<{ repositoryFullName: string; hostname: string; confidence: number }>> {
    if (candidates.length === 0) return [];
    try {
      const data = await this.gql<{
        issueRepositorySuggestions: {
          suggestions: Array<{ repositoryFullName: string; hostname: string; confidence: number }>;
        };
      }>(
        `query RepoSuggestions($issueId: String!, $agentSessionId: String!, $candidateRepositories: [CandidateRepository!]!) {
          issueRepositorySuggestions(issueId: $issueId, agentSessionId: $agentSessionId, candidateRepositories: $candidateRepositories) {
            suggestions {
              repositoryFullName
              hostname
              confidence
            }
          }
        }`,
        { issueId, agentSessionId, candidateRepositories: candidates },
      );
      return data.issueRepositorySuggestions?.suggestions ?? [];
    } catch {
      // Best-effort — if the API doesn't support this or fails, return empty
      return [];
    }
  }
}

// ---------------------------------------------------------------------------
// Proactive token refresh (standalone, no API call required)
// ---------------------------------------------------------------------------

const PROACTIVE_BUFFER_MS = 3_600_000; // 1 hour before expiry

/**
 * Proactively refresh the Linear OAuth token if it's expired or about to expire.
 * Returns true if refreshed, false if skipped (not needed or can't refresh).
 *
 * This is a standalone function that can be called from a timer without making
 * a Linear API request. It reads/writes auth-profiles.json directly.
 */
export async function refreshTokenProactively(
  pluginConfig?: Record<string, unknown>,
): Promise<{ refreshed: boolean; reason: string }> {
  // 1. Read auth-profiles.json, get linear:default profile
  let store: any;
  try {
    const raw = readFileSync(AUTH_PROFILES_PATH, "utf8");
    store = JSON.parse(raw);
  } catch {
    return { refreshed: false, reason: "auth-profiles.json not readable" };
  }

  const profile = store?.profiles?.["linear:default"];
  if (!profile) {
    return { refreshed: false, reason: "no linear:default profile found" };
  }

  // 2. Check if token is expired or will expire within 1 hour
  const expiresAt = profile.expiresAt ?? profile.expires;
  if (typeof expiresAt === "number" && Date.now() < expiresAt - PROACTIVE_BUFFER_MS) {
    return { refreshed: false, reason: "token still valid" };
  }

  // 3. Resolve credentials
  const clientId = (pluginConfig?.clientId as string) ?? process.env.LINEAR_CLIENT_ID;
  const clientSecret = (pluginConfig?.clientSecret as string) ?? process.env.LINEAR_CLIENT_SECRET;
  const refreshToken = profile.refreshToken ?? profile.refresh;

  if (!clientId || !clientSecret || !refreshToken) {
    return { refreshed: false, reason: "missing credentials (clientId, clientSecret, or refreshToken)" };
  }

  // 4. Refresh the token
  const result = await refreshLinearToken(clientId, clientSecret, refreshToken);

  // 5. Persist updated tokens back to auth-profiles.json (same pattern as persistToken())
  const newAccessToken = result.access_token;
  const newRefreshToken = result.refresh_token ?? refreshToken;
  const newExpiresAt = Date.now() + result.expires_in * 1000;

  try {
    // Re-read to avoid clobbering concurrent writes
    const freshRaw = readFileSync(AUTH_PROFILES_PATH, "utf8");
    const freshStore = JSON.parse(freshRaw);
    if (freshStore.profiles?.["linear:default"]) {
      freshStore.profiles["linear:default"].accessToken = newAccessToken;
      freshStore.profiles["linear:default"].access = newAccessToken;
      freshStore.profiles["linear:default"].refreshToken = newRefreshToken;
      freshStore.profiles["linear:default"].refresh = newRefreshToken;
      freshStore.profiles["linear:default"].expiresAt = newExpiresAt;
      freshStore.profiles["linear:default"].expires = newExpiresAt;
      writeFileSync(AUTH_PROFILES_PATH, JSON.stringify(freshStore, null, 2), "utf8");
    }
  } catch {
    // Best-effort persistence — token was refreshed even if write fails
  }

  return { refreshed: true, reason: "token refreshed successfully" };
}
