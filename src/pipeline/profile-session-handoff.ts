/** Durable cross-profile AgentSession handoffs for LilAgent and LilCoder. */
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

export type ConversationRole = "company" | "development";
export type ProfileSessionHandoffKind = "conversation" | "implementation" | "rename_branch";

export interface ProfileSessionHandoff {
  id: string;
  issueId: string;
  issueIdentifier: string;
  fromRole: ConversationRole;
  targetRole: ConversationRole;
  kind: ProfileSessionHandoffKind;
  instruction: string;
  targetBranch?: string;
  sourceSessionId: string;
  requestedAt: string;
}

interface ProfileSessionHandoffStore {
  version: 1;
  pending: Record<string, ProfileSessionHandoff>;
}

const DEFAULT_HANDOFF_PATH = join(
  homedir(),
  ".openclaw",
  "linear-profile-session-handoffs.json",
);

/** Resolve the owner-only mailbox shared by the cooperating gateway profiles. */
export function resolveProfileSessionHandoffPath(configPath?: string): string {
  if (!configPath) return DEFAULT_HANDOFF_PATH;
  if (configPath.startsWith("~/")) return configPath.replace("~", homedir());
  return configPath;
}

function emptyStore(): ProfileSessionHandoffStore {
  return { version: 1, pending: {} };
}

function readStore(configPath?: string): ProfileSessionHandoffStore {
  const filePath = resolveProfileSessionHandoffPath(configPath);
  if (!existsSync(filePath)) return emptyStore();
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<ProfileSessionHandoffStore>;
    return {
      version: 1,
      pending: parsed.pending && typeof parsed.pending === "object" ? parsed.pending : {},
    };
  } catch {
    return emptyStore();
  }
}

function writeStore(store: ProfileSessionHandoffStore, configPath?: string): void {
  const filePath = resolveProfileSessionHandoffPath(configPath);
  mkdirSync(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(store, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(tempPath, filePath);
}

/** Save or replace a pending cross-profile instruction for an issue. */
export function saveProfileSessionHandoff(
  input: Omit<ProfileSessionHandoff, "id" | "requestedAt">,
  configPath?: string,
): ProfileSessionHandoff {
  const store = readStore(configPath);
  const handoff: ProfileSessionHandoff = {
    ...input,
    id: randomUUID(),
    requestedAt: new Date().toISOString(),
  };
  store.pending[input.issueId] = handoff;
  writeStore(store, configPath);
  return handoff;
}

/** Read a pending cross-profile instruction without consuming it. */
export function getProfileSessionHandoff(
  issueId: string,
  configPath?: string,
): ProfileSessionHandoff | undefined {
  return readStore(configPath).pending[issueId];
}

/** Atomically consume one pending cross-profile instruction. */
export function takeProfileSessionHandoff(
  issueId: string,
  configPath?: string,
): ProfileSessionHandoff | undefined {
  const store = readStore(configPath);
  const handoff = store.pending[issueId];
  if (!handoff) return undefined;
  delete store.pending[issueId];
  writeStore(store, configPath);
  return handoff;
}

/** Remove a handoff after a failed delegation attempt. */
export function clearProfileSessionHandoff(issueId: string, configPath?: string): void {
  const store = readStore(configPath);
  if (!store.pending[issueId]) return;
  delete store.pending[issueId];
  if (Object.keys(store.pending).length === 0) {
    try {
      unlinkSync(resolveProfileSessionHandoffPath(configPath));
      return;
    } catch {
      // Fall back to writing the empty store when unlink races or is denied.
    }
  }
  writeStore(store, configPath);
}
