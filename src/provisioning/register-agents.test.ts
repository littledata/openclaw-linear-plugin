import { describe, it, expect } from "vitest";
import { ensureAgentsRegistered } from "./register-agents.js";
import type { RosterAgent } from "./agent-roster.js";

/** A fake plugin API whose mutateConfigFile applies the mutation to a held draft. */
function fakeApi(initial: Record<string, any>) {
  const draft = initial;
  const calls: Array<{ mode: string }> = [];
  const api = {
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    runtime: {
      config: {
        mutateConfigFile: async (params: any) => {
          calls.push({ mode: params.afterWrite.mode });
          await params.mutate(draft);
          return {};
        },
      },
    },
  } as any;
  return { api, draft, calls };
}

const ROSTER: RosterAgent[] = [
  {
    id: "apex",
    label: "Apex",
    tononeAgent: "apex",
    skills: ["apex-plan", "apex-review"],
    kind: "plan-implement",
    subagents: ["spine", "forge"],
    summary: "lead",
  },
  {
    id: "warden",
    label: "Warden",
    tononeAgent: "warden",
    skills: ["warden-audit"],
    kind: "review",
    reviewStyle: "comment",
    summary: "security",
  },
];

describe("ensureAgentsRegistered", () => {
  it("creates missing agents and preserves the existing main entry", async () => {
    const { api, draft, calls } = fakeApi({ agents: { list: [{ id: "main" }] } });
    const result = await ensureAgentsRegistered(api, ROSTER);

    expect(result.created).toEqual(["apex", "warden"]);
    expect(calls[0].mode).toBe("auto");
    const ids = draft.agents.list.map((e: any) => e.id);
    expect(ids).toEqual(["main", "apex", "warden"]);
    expect(draft.agents.defaults.skipBootstrap).toBe(true);
    expect(draft.agents.list[0].tools.deny).toContain("group:memory");

    const apex = draft.agents.list.find((e: any) => e.id === "apex");
    expect(apex.skills).toEqual(["apex-plan", "apex-review"]);
    expect(apex.subagents).toEqual({ allowAgents: ["spine", "forge"], delegationMode: "prefer" });

    const warden = draft.agents.list.find((e: any) => e.id === "warden");
    expect(warden.subagents).toBeUndefined();

    // Write-isolation: every provisioned agent denies host writes/exec but keeps
    // sessions_spawn so leads can delegate.
    expect(apex.tools.deny).toContain("group:runtime");
    expect(apex.tools.deny).toContain("group:memory");
    expect(apex.tools.deny).toContain("write");
    expect(apex.tools.deny).not.toContain("sessions_spawn");
  });

  it("initializes agents.list when absent", async () => {
    const { api, draft } = fakeApi({});
    await ensureAgentsRegistered(api, [ROSTER[0]]);
    expect(draft.agents.list.map((e: any) => e.id)).toEqual(["apex"]);
    expect(draft.agents.defaults.skipBootstrap).toBe(true);
  });

  it("preserves existing main-agent tool denials while disabling personal memory", async () => {
    const { api, draft } = fakeApi({
      agents: { list: [{ id: "main", tools: { deny: ["image"] } }] },
    });

    await ensureAgentsRegistered(api, [ROSTER[0]]);

    expect(draft.agents.list[0].tools.deny).toEqual(["image", "group:memory"]);
  });

  it("binds external skills without treating them as plugin-installed skills", async () => {
    const { api, draft } = fakeApi({});
    await ensureAgentsRegistered(api, [{
      ...ROSTER[1],
      externalSkills: ["bug-report-investigation"],
    }]);

    expect(draft.agents.list[0].skills).toEqual([
      "warden-audit",
      "bug-report-investigation",
    ]);
  });

  it("omits the skills allowlist when an agent inherits all installed skills", async () => {
    const { api, draft } = fakeApi({});
    await ensureAgentsRegistered(api, [{
      ...ROSTER[1],
      inheritAllSkills: true,
    }]);

    expect(draft.agents.list[0].skills).toBeUndefined();
  });

  it("keeps trusted runtime access while retaining direct mutation denials", async () => {
    const { api, draft } = fakeApi({});
    await ensureAgentsRegistered(api, [{
      ...ROSTER[1],
      allowHostRuntime: true,
    }]);

    expect(draft.agents.list[0].tools.deny).not.toContain("group:runtime");
    expect(draft.agents.list[0].tools.deny).toContain("write");
    expect(draft.agents.list[0].tools.deny).toContain("cli_codex");
  });

  it("does not clobber operator-set fields on existing agents (non-overwrite)", async () => {
    const { api, draft, calls: _c } = fakeApi({
      agents: { list: [{ id: "apex", model: "custom/model", skills: ["mine"] }] },
    });
    const result = await ensureAgentsRegistered(api, [ROSTER[0]]);
    const apex = draft.agents.list.find((e: any) => e.id === "apex");
    expect(apex.model).toBe("custom/model");
    expect(apex.skills).toEqual(["mine"]); // kept — already had skills
    expect(apex.subagents).toEqual({ allowAgents: ["spine", "forge"], delegationMode: "prefer" }); // filled (was absent)
    expect(result.updated).toEqual(["apex"]);
  });

  it("re-syncs skills/subagents on overwrite while keeping model", async () => {
    const { api, draft } = fakeApi({
      agents: { list: [{ id: "apex", model: "custom/model", skills: ["stale"] }] },
    });
    const result = await ensureAgentsRegistered(api, [ROSTER[0]], { overwrite: true });
    const apex = draft.agents.list.find((e: any) => e.id === "apex");
    expect(apex.model).toBe("custom/model");
    expect(apex.skills).toEqual(["apex-plan", "apex-review"]);
    expect(result.updated).toEqual(["apex"]);
  });

  it("removes a stale allowlist on overwrite for an inherit-all agent", async () => {
    const { api, draft } = fakeApi({
      agents: { list: [{ id: "warden", skills: ["stale"] }] },
    });
    await ensureAgentsRegistered(api, [{
      ...ROSTER[1],
      inheritAllSkills: true,
    }], { overwrite: true });

    expect(draft.agents.list[0].skills).toBeUndefined();
  });

  it("throws when the config mutation API is unavailable", async () => {
    const api = { logger: { info: () => {}, warn: () => {}, error: () => {} }, runtime: {} } as any;
    await expect(ensureAgentsRegistered(api, ROSTER)).rejects.toThrow(/mutateConfigFile/);
  });
});
