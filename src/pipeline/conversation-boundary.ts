/** Intent classification and system prompts for the LilAgent/LilCoder boundary. */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import type { LinearAgentApi } from "../api/linear-api.js";
import { resolveDefaultAgent } from "../infra/shared-profiles.js";
import { conversationalConfig, type ConversationalModeConfig } from "./mode-config.js";
import type { ConversationRole, ProfileSessionHandoffKind } from "./profile-session-handoff.js";

export type ConversationBoundaryIntent = "company" | "development" | "implementation" | "general";

export interface ConversationBoundaryResult {
  intent: ConversationBoundaryIntent;
  reasoning: string;
  fromFallback: boolean;
}

const VALID_INTENTS = new Set<ConversationBoundaryIntent>([
  "company",
  "development",
  "implementation",
  "general",
]);

const CLASSIFIER_PROMPT = `You route direct mentions between two assistants. Respond ONLY with JSON.

Intents:
- company: requires Littledata customer/account/shop/support/Intercom/Slack/business/Linear triage context or company operational tools
- development: asks for an explanation, diagnosis, review, or information about source code, repositories, pull requests, tests, builds, infrastructure, schemas, or developer tooling, without asking to change anything
- implementation: asks to edit code/config, fix/refactor/build something, run delivery work, deploy, rename a branch, or otherwise mutate a development workspace
- general: greetings, thanks, acknowledgements, or ambiguous conversation that should remain with the explicitly mentioned assistant

Rules:
- Choose company whenever private customer/account/support evidence is necessary, even if the underlying symptom may be technical.
- Choose development when the answer can be produced from development knowledge and read-only repository/PR evidence.
- Choose implementation only for an explicit requested change or development mutation.
- One short sentence of reasoning.`;

/** Classify a direct mention for responsibility routing. */
export async function classifyConversationBoundary(
  api: OpenClawPluginApi,
  input: {
    message: string;
    issueTitle: string;
    issueDescription?: string | null;
    issueId?: string;
  },
  pluginConfig?: Record<string, unknown>,
): Promise<ConversationBoundaryResult> {
  // Explicit delivery commands are safe to route deterministically. This keeps
  // session creation working even when the sealed model classifier is
  // temporarily unavailable; ambiguous conversation still uses the model.
  // Handing a review to LilReviewer is a tool call either assistant can make
  // (review_requests); it is not development work, so it stays put.
  if (isReviewerHandoffRequest(input.message)) {
    return { intent: "general", reasoning: "review hand-off to LilReviewer", fromFallback: true };
  }
  const deterministic = boundaryRegexFallback(input.message);
  if (deterministic.intent === "implementation") return deterministic;

  const message = [
    CLASSIFIER_PROMPT,
    "",
    `Issue: ${input.issueTitle}`,
    `Description excerpt: ${(input.issueDescription ?? "").slice(0, 500)}`,
    `Direct mention: ${input.message.slice(0, 1_000)}`,
    "",
    'Respond ONLY with: {"intent":"company|development|implementation|general","reasoning":"..."}',
  ].join("\n");
  try {
    const { runAgent } = await import("../agent/agent.js");
    const configured = pluginConfig?.classifierAgentId;
    const agentId = typeof configured === "string" && configured
      ? configured
      : resolveDefaultAgent(api);
    const result = await runAgent({
      api,
      agentId,
      // This is an isolated one-shot classifier. Reusing a stable session id
      // can collide with a retired Codex harness generation and force every
      // subsequent boundary decision onto the regex fallback.
      sessionId:
        `conversation-boundary-${(input.issueId ?? "shared").replace(/[^a-zA-Z0-9_.-]/g, "-")}` +
        `-${randomUUID()}`,
      message,
      timeoutMs: 10_000,
      readOnly: true,
      toolsDeny: [
        "group:fs",
        "group:web",
        "group:memory",
        "sessions_list",
        "sessions_history",
        "linear_issues",
        "coding_sessions",
        "dispatch_history",
        "container_exec",
        "container_write_file",
        "container_read_file",
        "container_apply_patch",
        "container_status",
        "container_clone_repo",
        "container_search_code",
        "cli_codex",
        "cli_claude",
        "cli_gemini",
      ],
      streaming: {
        // A streaming callback forces the policy-enforced embedded runner. The
        // classifier is invisible to Linear and may not use any tools.
        linearApi: {
          emitActivity: async () => undefined,
        } as unknown as LinearAgentApi,
        agentSessionId: "conversation-boundary",
        ephemeralActivity: true,
      },
      extraSystemPrompt:
        "You are a sealed routing classifier. Never call tools. Return only the requested JSON.",
    });
    const parsed = parseBoundaryResponse(result.output);
    if (parsed) return parsed;
  } catch (err) {
    api.logger.warn(`Conversation boundary classifier failed: ${err}`);
  }
  return boundaryRegexFallback(input.message);
}

function parseBoundaryResponse(raw: string): ConversationBoundaryResult | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1));
    if (!VALID_INTENTS.has(parsed.intent)) return null;
    return {
      intent: parsed.intent,
      reasoning: typeof parsed.reasoning === "string" ? parsed.reasoning : "classified by model",
      fromFallback: false,
    };
  } catch {
    return null;
  }
}

/** Conservative no-model fallback for direct-mention routing. */
export function boundaryRegexFallback(message: string): ConversationBoundaryResult {
  if (/\b(customer|merchant|account|shop|intercom|support|slack|conversation|subscription|billing|sales|linear asks?)\b/i.test(message)) {
    return { intent: "company", reasoning: "company/customer keyword matched", fromFallback: true };
  }
  if (
    /\b(implement|fix|change|edit|refactor|build|deploy|migrate|rename\s+(?:the\s+)?branch|open\s+(?:a\s+)?pr|commit|push)\b/i.test(message) ||
    /\b(?:should|needs?\s+to|must)\s+(?:be\s+)?(?:refresh(?:ed)?|update(?:d)?|change(?:d)?|fix(?:ed)?|implement(?:ed)?|refactor(?:ed)?|deploy(?:ed)?)\b/i.test(message) ||
    /\b(?:create|start|spawn|open|launch)\s+(?:(?:a|an|the|new|another|fresh)\s+)?(?:(?:lilcoder|coding|agent)\s+)?session\b/i.test(message) ||
    /\b(?:delegate|hand\s*off|route|send|assign)\b[\s\S]{0,80}\b(?:lilcoder|coding|implementation|agent\s+session)\b/i.test(message)
  ) {
    return { intent: "implementation", reasoning: "development mutation keyword matched", fromFallback: true };
  }
  if (/\b(code|repository|repo|pull request|\bpr\b|test|build|typescript|javascript|api|database|schema|terraform|kubernetes|docker|git|branch|function|class|module)\b/i.test(message)) {
    return { intent: "development", reasoning: "development knowledge keyword matched", fromFallback: true };
  }
  return { intent: "general", reasoning: "no responsibility-specific keyword matched", fromFallback: true };
}

/** Whether a message asks to have LilReviewer review something. */
export function isReviewerHandoffRequest(message: string): boolean {
  return /\blil\s*-?\s*reviewer\b/i.test(message) && /\b(?:re-?)?review\b/i.test(message);
}

/** Resolve the action imposed by the current profile boundary. */
export function resolveConversationBoundaryAction(
  role: ConversationRole,
  intent: ConversationBoundaryIntent,
): { action: "local" } | {
  action: "handoff";
  targetRole: ConversationRole;
  kind: ProfileSessionHandoffKind;
} {
  if (intent === "general" || intent === role) return { action: "local" };
  if (intent === "implementation") {
    return { action: "handoff", targetRole: "development", kind: "implementation" };
  }
  return { action: "handoff", targetRole: intent, kind: "conversation" };
}

function defaultPromptPath(role: ConversationRole): string | undefined {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const relative = role === "company" ? "lilagent.md" : "lilcoder.md";
  const candidates = [
    resolve(moduleDir, "../../agent-prompts", relative),
    resolve(moduleDir, "../../../agent-prompts", relative),
  ];
  return candidates.find(existsSync);
}

/** Load the configured Markdown system prompt, falling back to the shipped role prompt. */
export function loadConversationalSystemPrompt(
  pluginConfig?: Record<string, unknown>,
): string | undefined {
  const config = conversationalConfig(pluginConfig) as ConversationalModeConfig;
  const role = config.role;
  if (role !== "company" && role !== "development") return undefined;
  const configured = typeof config.systemPromptPath === "string" && config.systemPromptPath.trim()
    ? config.systemPromptPath.trim().replace(/^~(?=\/)/, process.env.HOME ?? "")
    : undefined;
  const promptPath = configured ?? defaultPromptPath(role);
  if (!promptPath || !existsSync(promptPath)) return undefined;
  return readFileSync(promptPath, "utf8").trim();
}
