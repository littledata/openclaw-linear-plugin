/**
 * Durable LilAgent -> LilCoder handoffs shared by the two gateway profiles.
 *
 * LilAgent and LilCoder authenticate as different Linear apps and run in
 * different OpenClaw processes. The issue delegation creates LilCoder's native
 * AgentSession; this small file-backed mailbox carries the bounded instruction
 * that caused the delegation so the coding profile can choose the correct
 * orchestration path instead of guessing from old issue context.
 */
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type CodingSessionHandoffOperation = "start" | "rename_branch";

/**
 * Normalize a human branch request while retaining the ticket identifier.
 * @param identifier - Linear issue identifier
 * @param requested - user-requested branch suffix or complete branch
 * @returns a valid ticket-scoped branch name
 */
export function normalizeManagedBranch(identifier: string, requested: string): string {
  const trimmed = requested.trim();
  if (!trimmed) throw new Error("branch is required for action='rename_branch'");
  const branch = trimmed.toLocaleLowerCase().startsWith(`${identifier.toLocaleLowerCase()}/`)
    ? trimmed
    : `${identifier}/${trimmed}`;
  if (
    branch.length > 200 ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.endsWith(".") ||
    branch.includes("..") ||
    branch.includes("@{") ||
    /[\s~^:?*[\\`$\x00-\x1f\x7f]/.test(branch) ||
    branch.split("/").some((part) => !part || part.startsWith(".") || part.endsWith(".lock"))
  ) {
    throw new Error(`Invalid git branch name: "${requested}"`);
  }
  return branch;
}

/**
 * Recognize an explicit branch-rename instruction in a coding AgentSession.
 * This deliberately accepts only narrow imperative forms so ordinary prompts
 * cannot accidentally enter maintenance mode.
 * @param identifier - Linear issue identifier
 * @param message - user-authored AgentSession prompt
 * @returns normalized target branch, or null for non-maintenance prompts
 */
export function parseBranchRenameRequest(
  identifier: string,
  message: string,
): string | null {
  const patterns = [
    /\brename\s+(?:the\s+)?branch\s+(?:to|as)\s+[`"']?([A-Za-z0-9._/-]+)[`"']?/i,
    /\bbranch\s+renamed\s+(?:to|as)\s+[`"']?([A-Za-z0-9._/-]+)[`"']?/i,
  ];
  for (const pattern of patterns) {
    const match = message.match(pattern);
    if (match?.[1]) return normalizeManagedBranch(identifier, match[1]);
  }
  return null;
}

export interface CodingSessionHandoff {
  id: string;
  issueId: string;
  issueIdentifier: string;
  operation: CodingSessionHandoffOperation;
  instruction: string;
  targetBranch?: string;
  requestedAt: string;
  requestedBy: "lilagent" | "coding-session";
}

interface CodingSessionHandoffStore {
  version: 1;
  pending: Record<string, CodingSessionHandoff>;
}

const DEFAULT_HANDOFF_PATH = join(
  homedir(),
  ".openclaw",
  "linear-coding-session-handoffs.json",
);

/** Resolve the shared handoff mailbox path from config. */
export function resolveCodingSessionHandoffPath(configPath?: string): string {
  if (!configPath) return DEFAULT_HANDOFF_PATH;
  if (configPath.startsWith("~/")) return configPath.replace("~", homedir());
  return configPath;
}

function emptyStore(): CodingSessionHandoffStore {
  return { version: 1, pending: {} };
}

function readStore(configPath?: string): CodingSessionHandoffStore {
  const filePath = resolveCodingSessionHandoffPath(configPath);
  if (!existsSync(filePath)) return emptyStore();
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<CodingSessionHandoffStore>;
    return {
      version: 1,
      pending: parsed.pending && typeof parsed.pending === "object" ? parsed.pending : {},
    };
  } catch {
    return emptyStore();
  }
}

function writeStore(store: CodingSessionHandoffStore, configPath?: string): void {
  const filePath = resolveCodingSessionHandoffPath(configPath);
  mkdirSync(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(store, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(tempPath, filePath);
}

/**
 * Save or replace the pending LilAgent instruction for an issue.
 * @param input - bounded handoff fields supplied by the management tool
 * @param configPath - optional shared mailbox path
 * @returns the persisted handoff
 */
export function saveCodingSessionHandoff(
  input: Omit<CodingSessionHandoff, "id" | "requestedAt" | "requestedBy">,
  configPath?: string,
): CodingSessionHandoff {
  const store = readStore(configPath);
  const handoff: CodingSessionHandoff = {
    ...input,
    id: randomUUID(),
    requestedAt: new Date().toISOString(),
    requestedBy: "lilagent",
  };
  store.pending[input.issueId] = handoff;
  writeStore(store, configPath);
  return handoff;
}

/** Read a pending handoff without consuming it. */
export function getCodingSessionHandoff(
  issueId: string,
  configPath?: string,
): CodingSessionHandoff | undefined {
  return readStore(configPath).pending[issueId];
}

/**
 * Atomically remove and return one issue handoff before LilCoder executes it.
 * @param issueId - Linear issue UUID
 * @param configPath - optional shared mailbox path
 * @returns the pending handoff, or undefined
 */
export function takeCodingSessionHandoff(
  issueId: string,
  configPath?: string,
): CodingSessionHandoff | undefined {
  const store = readStore(configPath);
  const handoff = store.pending[issueId];
  if (!handoff) return undefined;
  delete store.pending[issueId];
  writeStore(store, configPath);
  return handoff;
}

/** Delete a pending handoff after a failed delegation request. */
export function clearCodingSessionHandoff(issueId: string, configPath?: string): void {
  const store = readStore(configPath);
  if (!store.pending[issueId]) return;
  delete store.pending[issueId];
  if (Object.keys(store.pending).length === 0) {
    const filePath = resolveCodingSessionHandoffPath(configPath);
    try {
      unlinkSync(filePath);
      return;
    } catch {
      // Fall back to writing the empty store when unlink races or is denied.
    }
  }
  writeStore(store, configPath);
}
