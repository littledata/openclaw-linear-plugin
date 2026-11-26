/**
 * Return the stable OpenClaw session used by Apex while clarifying and planning
 * one Linear ticket. Keeping both activities in one context prevents every
 * grill-me question from appearing as a separate OpenClaw conversation.
 * @param issueIdentifier - Linear issue identifier, e.g. `CORE-1753`
 * @returns ticket-scoped Apex session id
 */
export function apexContextSessionId(issueIdentifier: string): string {
  return `linear-apex-${issueIdentifier}`;
}
