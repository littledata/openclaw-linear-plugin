import { describe, expect, it, vi, beforeEach } from "vitest";
import { AsyncLocalStorage } from "node:async_hooks";

// Mock dependencies so we can control runAgentOnce behavior
const mockRunEmbedded = vi.fn();
const mockRunSubprocess = vi.fn();
const mockGetExtensionAPI = vi.fn();
const mockResolveWatchdogConfig = vi.fn().mockReturnValue({
  inactivityMs: 120_000,
  maxTotalMs: 7_200_000,
  toolTimeoutMs: 600_000,
});

vi.mock("./watchdog.js", () => ({
  InactivityWatchdog: class {
    wasKilled = false;
    silenceMs = 0;
    start() {}
    tick() {}
    pause() {}
    resume() {}
    stop() {}
  },
  resolveWatchdogConfig: (...args: any[]) => mockResolveWatchdogConfig(...args),
}));

// We need to test the runAgent retry wrapper. Since runAgentOnce is internal,
// we test through runAgent by controlling the embedded/subprocess behavior.
// The simplest approach: mock the entire module internals via the extension API.

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: vi.fn().mockReturnValue("{}"),
    mkdirSync: vi.fn(),
  };
});

import {
  abortRunsFor,
  formatToolActivityParameter,
  formatToolActivityResult,
  formatToolActivityTitle,
  formatToolActivityValue,
  runAgent,
} from "./agent.js";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";

function createApi(): OpenClawPluginApi {
  return {
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    },
    runtime: {
      config: {
        current: vi.fn().mockReturnValue({ agents: { list: [] } }),
      },
      system: {
        runCommandWithTimeout: vi.fn().mockResolvedValue({
          code: 0,
          stdout: JSON.stringify({ result: { payloads: [{ text: "subprocess output" }] } }),
          stderr: "",
        }),
      },
    },
    pluginConfig: {},
  } as unknown as OpenClawPluginApi;
}

describe("runAgent subprocess", () => {
  it("extracts text from JSON payloads", async () => {
    const api = createApi();
    (api.runtime.system as any).runCommandWithTimeout = vi.fn().mockResolvedValue({
      code: 0,
      stdout: JSON.stringify({ result: { payloads: [{ text: "hello" }, { text: "world" }] } }),
      stderr: "",
    });

    const result = await runAgent({
      api,
      agentId: "test-agent",
      sessionId: "session-1",
      message: "do something",
    });

    expect(result.success).toBe(true);
    expect(result.output).toContain("hello");
    expect(result.output).toContain("world");
  });

  it("uses raw stdout when JSON parsing fails", async () => {
    const api = createApi();
    (api.runtime.system as any).runCommandWithTimeout = vi.fn().mockResolvedValue({
      code: 0,
      stdout: "plain text output",
      stderr: "",
    });

    const result = await runAgent({
      api,
      agentId: "test-agent",
      sessionId: "session-1",
      message: "do something",
    });

    expect(result.success).toBe(true);
    expect(result.output).toBe("plain text output");
  });

  it("uses stderr when command fails with no stdout", async () => {
    const api = createApi();
    (api.runtime.system as any).runCommandWithTimeout = vi.fn().mockResolvedValue({
      code: 1,
      stdout: "",
      stderr: "error from stderr",
    });

    const result = await runAgent({
      api,
      agentId: "test-agent",
      sessionId: "session-1",
      message: "do something",
    });

    expect(result.success).toBe(false);
    expect(result.output).toContain("error from stderr");
  });

  it("includes agentId in command arguments", async () => {
    const api = createApi();
    const runCmd = vi.fn().mockResolvedValue({
      code: 0,
      stdout: "ok",
      stderr: "",
    });
    (api.runtime.system as any).runCommandWithTimeout = runCmd;

    await runAgent({
      api,
      agentId: "my-agent",
      sessionId: "session-1",
      message: "test",
    });

    const args = runCmd.mock.calls[0][0];
    expect(args).toContain("my-agent");
    expect(args).toContain("--agent");
  });

  it("passes timeout in seconds to subprocess", async () => {
    const api = createApi();
    const runCmd = vi.fn().mockResolvedValue({
      code: 0,
      stdout: "ok",
      stderr: "",
    });
    (api.runtime.system as any).runCommandWithTimeout = runCmd;

    await runAgent({
      api,
      agentId: "test",
      sessionId: "session-1",
      message: "test",
      timeoutMs: 60_000,
    });

    const args: string[] = runCmd.mock.calls[0][0];
    const timeoutIdx = args.indexOf("--timeout");
    expect(timeoutIdx).toBeGreaterThan(-1);
    expect(args[timeoutIdx + 1]).toBe("60");
  });

  it("handles empty payloads array", async () => {
    const api = createApi();
    (api.runtime.system as any).runCommandWithTimeout = vi.fn().mockResolvedValue({
      code: 0,
      stdout: JSON.stringify({ result: { payloads: [] } }),
      stderr: "",
    });

    const result = await runAgent({
      api,
      agentId: "test",
      sessionId: "s1",
      message: "test",
    });

    expect(result.success).toBe(true);
    // Falls back to raw stdout when no payload text
    expect(result.output).toBeTruthy();
  });

  it("handles null payloads text", async () => {
    const api = createApi();
    (api.runtime.system as any).runCommandWithTimeout = vi.fn().mockResolvedValue({
      code: 0,
      stdout: JSON.stringify({ result: { payloads: [{ text: null }, { text: "real" }] } }),
      stderr: "",
    });

    const result = await runAgent({
      api,
      agentId: "test",
      sessionId: "s1",
      message: "test",
    });

    expect(result.success).toBe(true);
    expect(result.output).toContain("real");
  });
});

  it("extracts text from flat envelope (payloads at top level)", async () => {
    const api = createApi();
    (api.runtime.system as any).runCommandWithTimeout = vi.fn().mockResolvedValue({
      code: 0,
      stdout: JSON.stringify({ payloads: [{ text: "flat response" }], meta: {} }),
      stderr: "",
    });

    const result = await runAgent({
      api,
      agentId: "test",
      sessionId: "s1",
      message: "test",
    });

    expect(result.success).toBe(true);
    expect(result.output).toBe("flat response");
  });

  it("strips plugin init log noise before JSON blob", async () => {
    const api = createApi();
    const noisyOutput = [
      "[plugins] Dispatch gateway methods registered",
      "[plugins] Linear agent extension registered (agent: zoe)",
      '[plugins] cli tools registered: cli_codex, cli_claude, cli_gemini (agent default: cli_codex)',
      JSON.stringify({ payloads: [{ text: "clean response" }], meta: {} }),
    ].join("\n");
    (api.runtime.system as any).runCommandWithTimeout = vi.fn().mockResolvedValue({
      code: 0,
      stdout: noisyOutput,
      stderr: "",
    });

    const result = await runAgent({
      api,
      agentId: "test",
      sessionId: "s1",
      message: "test",
    });

    expect(result.success).toBe(true);
    expect(result.output).toBe("clean response");
    expect(result.output).not.toContain("[plugins]");
    expect(result.output).not.toContain("payloads");
  });

describe("runAgent date/time injection", () => {
  it("injects current date/time into the message sent to subprocess", async () => {
    const api = createApi();
    const runCmd = vi.fn().mockResolvedValue({
      code: 0,
      stdout: JSON.stringify({ result: { payloads: [{ text: "done" }] } }),
      stderr: "",
    });
    (api.runtime.system as any).runCommandWithTimeout = runCmd;

    await runAgent({
      api,
      agentId: "test",
      sessionId: "s1",
      message: "do something",
    });

    // The --message arg should contain the date context prefix
    const args: string[] = runCmd.mock.calls[0][0];
    const msgIdx = args.indexOf("--message");
    const passedMessage = args[msgIdx + 1];
    expect(passedMessage).toMatch(/^\[Current date\/time:.*\d{4}.*\]/);
    expect(passedMessage).toContain("do something");
  });

  it("includes ISO timestamp in the injected context", async () => {
    const api = createApi();
    const runCmd = vi.fn().mockResolvedValue({
      code: 0,
      stdout: "ok",
      stderr: "",
    });
    (api.runtime.system as any).runCommandWithTimeout = runCmd;

    await runAgent({
      api,
      agentId: "test",
      sessionId: "s1",
      message: "test task",
    });

    const args: string[] = runCmd.mock.calls[0][0];
    const msgIdx = args.indexOf("--message");
    const passedMessage = args[msgIdx + 1];
    // Should contain ISO format like 2026-02-19T05:45:00.000Z
    expect(passedMessage).toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  });
});

describe("runAgent retry wrapper", () => {
  it("returns success on first attempt when no watchdog kill", async () => {
    const api = createApi();
    // Mock subprocess fallback (no streaming → uses subprocess)
    (api.runtime.system as any).runCommandWithTimeout = vi.fn().mockResolvedValue({
      code: 0,
      stdout: JSON.stringify({ result: { payloads: [{ text: "done" }] } }),
      stderr: "",
    });

    const result = await runAgent({
      api,
      agentId: "test-agent",
      sessionId: "session-1",
      message: "do something",
    });

    expect(result.success).toBe(true);
    expect(result.output).toContain("done");
    // Should only call once
    expect((api.runtime.system as any).runCommandWithTimeout).toHaveBeenCalledOnce();
  });

  it("returns failure without retry on normal (non-watchdog) failure", async () => {
    const api = createApi();
    (api.runtime.system as any).runCommandWithTimeout = vi.fn().mockResolvedValue({
      code: 1,
      stdout: "",
      stderr: "some error",
    });

    const result = await runAgent({
      api,
      agentId: "test-agent",
      sessionId: "session-1",
      message: "do something",
    });

    expect(result.success).toBe(false);
    expect(result.watchdogKilled).toBeUndefined();
    // Only one attempt — no retry for non-watchdog failures
    expect((api.runtime.system as any).runCommandWithTimeout).toHaveBeenCalledOnce();
  });

  it("does not retry on success", async () => {
    const api = createApi();
    const runCmd = vi.fn().mockResolvedValue({
      code: 0,
      stdout: JSON.stringify({ result: { payloads: [{ text: "all good" }] } }),
      stderr: "",
    });
    (api.runtime.system as any).runCommandWithTimeout = runCmd;

    const result = await runAgent({
      api,
      agentId: "test-agent",
      sessionId: "session-1",
      message: "do something",
    });

    expect(result.success).toBe(true);
    expect(runCmd).toHaveBeenCalledOnce();
  });
});

describe("embedded tool activity projection", () => {
  it("retries once when OpenClaw runtime recovery interrupts an embedded run", async () => {
    const api = createApi() as any;
    const emitActivity = vi.fn().mockResolvedValue(undefined);
    const runtimeAbort = Object.assign(new Error("agent run aborted"), {
      name: "AbortError",
    });
    const runEmbeddedAgent = vi.fn()
      .mockRejectedValueOnce(runtimeAbort)
      .mockResolvedValueOnce({
        payloads: [{ text: "REVIEW: pass" }],
        meta: { durationMs: 10 },
      });
    api.runtime.agent = {
      defaults: { provider: "openrouter", model: "test-model" },
      resolveAgentWorkspaceDir: vi.fn(() => "/workspace/test"),
      resolveAgentDir: vi.fn(() => "/profile/agents/test/agent"),
      session: { resolveStorePath: () => "/tmp/apex/sessions/sessions.json", patchSessionEntry: async ({fallbackEntry}: any) => fallbackEntry },
      runEmbeddedAgent,
    };

    const result = await runAgent({
      api,
      agentId: "apex-reviewer",
      sessionId: "linear-apex-reviewer-CORE-1-0",
      issueIdentifier: "CORE-1",
      message: "review",
      readOnly: true,
      streaming: { linearApi: { emitActivity } as any, agentSessionId: "linear-session" },
    });

    expect(result).toMatchObject({ success: true, output: "REVIEW: pass" });
    expect(runEmbeddedAgent).toHaveBeenCalledTimes(2);
    expect(emitActivity).toHaveBeenCalledWith(
      "linear-session",
      {
        type: "error",
        body: "Agent interrupted by OpenClaw runtime recovery. Retrying once...",
      },
    );
  });

  it("does not retry a user-requested stop", async () => {
    const api = createApi() as any;
    const runtimeAbort = Object.assign(new Error("agent run aborted"), {
      name: "AbortError",
    });
    const runEmbeddedAgent = vi.fn().mockImplementation(async (opts: any) => {
      expect(abortRunsFor("CORE-STOP")).toBe(1);
      expect(opts.abortSignal.aborted).toBe(true);
      throw runtimeAbort;
    });
    api.runtime.agent = {
      defaults: { provider: "openrouter", model: "test-model" },
      resolveAgentWorkspaceDir: vi.fn(() => "/workspace/test"),
      resolveAgentDir: vi.fn(() => "/profile/agents/test/agent"),
      session: { resolveStorePath: () => "/tmp/apex/sessions/sessions.json", patchSessionEntry: async ({fallbackEntry}: any) => fallbackEntry },
      runEmbeddedAgent,
    };

    const result = await runAgent({
      api,
      agentId: "apex-reviewer",
      sessionId: "linear-apex-reviewer-CORE-STOP-0",
      issueIdentifier: "CORE-STOP",
      abortKey: "CORE-STOP",
      message: "review",
      readOnly: true,
      streaming: {
        linearApi: { emitActivity: vi.fn().mockResolvedValue(undefined) } as any,
        agentSessionId: "linear-session",
      },
    });

    expect(result).toEqual({ success: false, output: "Agent run was stopped." });
    expect(runEmbeddedAgent).toHaveBeenCalledOnce();
  });

  it("runs a read-only agent with no Linear session through the embedded runner", async () => {
    const api = createApi() as any;
    const runEmbeddedAgent = vi.fn().mockResolvedValue({
      payloads: [{ text: "SECURITY: pass" }],
      meta: {},
    });
    api.runtime.agent = {
      defaults: { provider: "openrouter", model: "test-model" },
      resolveAgentWorkspaceDir: vi.fn(() => "/workspace/test"),
      resolveAgentDir: vi.fn(() => "/profile/agents/test/agent"),
      session: { resolveStorePath: () => "/tmp/warden/sessions/sessions.json", patchSessionEntry: async ({ fallbackEntry }: any) => fallbackEntry },
      runEmbeddedAgent,
    };

    const result = await runAgent({
      api,
      agentId: "warden",
      sessionId: "linear-warden-PR-ld-shopify-1942-0",
      issueIdentifier: "PR-ld-shopify-1942",
      message: "review",
      readOnly: true,
    });

    expect(runEmbeddedAgent).toHaveBeenCalledOnce();
    expect(result.output).not.toMatch(/requires the embedded runner/);
  });

  it("emits one ephemeral start and one completed action paired by toolCallId", async () => {
    const api = createApi() as any;
    const emitActivity = vi.fn().mockResolvedValue(undefined);
    const webhookRequestScope = new AsyncLocalStorage<string>();
    const runEmbeddedAgent = vi.fn().mockImplementation(async (opts: any) => {
      // An embedded turn must not inherit the narrow client attached to the
      // Linear webhook request. Native sessions_spawn should use OpenClaw's
      // trusted internal operator client instead.
      expect(webhookRequestScope.getStore()).toBeUndefined();
      expect(opts.shouldEmitToolResult()).toBe(false);
      expect(opts.shouldEmitToolOutput()).toBe(false);
      opts.onPartialReply({
        text: "I’m checking the local diff first so the review is based on the authoritative workspace.",
      });
      opts.onAgentEvent({
        stream: "tool",
        data: {
          phase: "start",
          name: "container_exec",
          toolCallId: "call-1",
          args: { command: "git diff", workdir: "/work/repo" },
        },
      });
      opts.onAgentToolResult({
        toolName: "container_exec",
        result: { success: true, stdout: "diff output" },
        isError: false,
      });
      opts.onAgentEvent({
        stream: "tool",
        data: { phase: "result", name: "container_exec", toolCallId: "call-1", isError: false },
      });
      return { payloads: [{ text: "REVIEW: pass" }], meta: { durationMs: 10 } };
    });
    api.runtime.agent = {
      resolveAgentWorkspaceDir: vi.fn(() => "/workspace/apex"),
      resolveAgentDir: vi.fn(() => "/profile/agents/apex/agent"),
      defaults: { provider: "openrouter", model: "test-model" },
      runEmbeddedAgent,
      session: { resolveStorePath: () => "/profile/agents/apex/agent/openclaw-agent.sqlite", patchSessionEntry: async ({fallbackEntry}: any) => fallbackEntry },
    };

    const snapshot = {
      tools: { deny: ["gateway"] },
      agents: { entries: { apex: { model: "openai/test-planner" } } },
    };
    vi.mocked(api.runtime.config.current).mockReturnValue(snapshot as any);
    const result = await webhookRequestScope.run("narrow-linear-webhook-client", () =>
      runAgent({
        api,
        agentId: "apex",
        sessionId: "linear-apex-CORE-1-0",
        issueIdentifier: "CORE-1",
        message: "review",
        readOnly: true,
        streaming: { linearApi: { emitActivity } as any, agentSessionId: "linear-session" },
      }),
    );

    expect(result.success).toBe(true);
    expect(runEmbeddedAgent).toHaveBeenCalledWith(expect.objectContaining({
      workspaceDir: "/workspace/apex",
      agentDir: "/profile/agents/apex/agent",
      provider: "openai",
      model: "test-planner",
      sessionTarget: expect.objectContaining({ agentId: "apex", storePath: "/profile/agents/apex/agent/openclaw-agent.sqlite" }),
      config: expect.objectContaining({ tools: { deny: expect.arrayContaining(["gateway", "write", "edit"]) } }),
    }));
    expect(snapshot.tools.deny).toEqual(["gateway"]);
    expect(emitActivity).toHaveBeenCalledTimes(3);
    expect(emitActivity).toHaveBeenNthCalledWith(
      1,
      "linear-session",
      {
        type: "thought",
        body: "I’m checking the local diff first so the review is based on the authoritative workspace.",
      },
      undefined,
    );
    expect(emitActivity).toHaveBeenNthCalledWith(
      2,
      "linear-session",
      {
        type: "action",
        action: "Shell",
        parameter: "git diff",
      },
      { ephemeral: true },
    );
    expect(emitActivity).toHaveBeenNthCalledWith(
      3,
      "linear-session",
      expect.objectContaining({
        type: "action",
        action: "Shell",
        parameter: "git diff",
        result: "diff output",
      }),
      undefined,
    );
    expect(runEmbeddedAgent.mock.calls[0][0].extraSystemPrompt).toContain(
      "Repository shell commands are allowed only through the container_* tools",
    );
    expect(runEmbeddedAgent.mock.calls[0][0].extraSystemPrompt).toContain(
      "LINEAR PROGRESS VISIBILITY",
    );
    expect(runEmbeddedAgent.mock.calls[0][0].extraSystemPrompt).not.toContain("Do not run shell commands");
    expect(runEmbeddedAgent.mock.calls[0][0]).not.toHaveProperty("agentHarnessRuntimeOverride");
    expect(runEmbeddedAgent.mock.calls[0][0].sessionTarget).toEqual({
      agentId: "apex",
      sessionId: "linear-apex-CORE-1-0",
      sessionKey: "agent:apex:linear:direct:linear-apex-CORE-1-0",
      storePath: "/profile/agents/apex/agent/openclaw-agent.sqlite",
    });
    // Cross-agent (isolated) subagent spawns need the gateway subagent runtime
    // binding (supplies operator.write); every embedded run must request it.
    expect(runEmbeddedAgent.mock.calls[0][0].allowGatewaySubagentBinding).toBe(true);
  });

  it("forwards codex app-server stream:\"assistant\" narration to Linear as a thought", async () => {
    const api = createApi() as any;
    const emitActivity = vi.fn().mockResolvedValue(undefined);
    const runEmbeddedAgent = vi.fn().mockImplementation(async (opts: any) => {
      // The codex app-server delivers the agent's narration as an `assistant`
      // stream event — NOT via onPartialReply/onBlockReply.
      opts.onAgentEvent({
        stream: "assistant",
        data: { text: "I'm checking the ticket's current branch and prior changes first." },
      });
      opts.onAgentEvent({
        stream: "tool",
        data: { phase: "start", name: "container_exec", toolCallId: "c1", args: { command: "git status" } },
      });
      opts.onAgentEvent({
        stream: "tool",
        data: { phase: "result", name: "container_exec", toolCallId: "c1", isError: false },
      });
      return { payloads: [{ text: "done" }], meta: { durationMs: 5 } };
    });
    api.runtime.agent = {
      defaults: { provider: "openrouter", model: "test-model" },
      resolveAgentWorkspaceDir: vi.fn(() => "/workspace/test"),
      resolveAgentDir: vi.fn(() => "/profile/agents/apex/agent"),
      session: { resolveStorePath: () => "/tmp/apex/sessions/sessions.json", patchSessionEntry: async ({fallbackEntry}: any) => fallbackEntry },
      runEmbeddedAgent,
    };

    await runAgent({
      api,
      agentId: "apex",
      sessionId: "linear-impl-CORE-9",
      issueIdentifier: "CORE-9",
      message: "implement",
      streaming: { linearApi: { emitActivity } as any, agentSessionId: "linear-session" },
    });

    // The assistant narration is emitted as a thought BEFORE the tool card.
    expect(emitActivity).toHaveBeenNthCalledWith(
      1,
      "linear-session",
      { type: "thought", body: "I'm checking the ticket's current branch and prior changes first." },
      undefined,
    );
  });

  it("forwards codex item/preamble narration to the Apex Linear session", async () => {
    const api = createApi() as any;
    const emitActivity = vi.fn().mockResolvedValue(undefined);
    const runEmbeddedAgent = vi.fn().mockImplementation(async (opts: any) => {
      opts.onAgentEvent({
        stream: "item",
        data: {
          kind: "preamble",
          itemId: "apex-commentary",
          progressText: "The ticket context is loaded; I’m checking the active branch next.",
        },
      });
      opts.onAgentEvent({
        stream: "tool",
        data: {
          phase: "start",
          name: "openclawcontainer_exec",
          toolCallId: "c1",
          args: { command: "git status --short" },
        },
      });
      opts.onAgentToolResult({
        toolName: "openclawcontainer_exec",
        result: { stdout: "clean", exitCode: 0 },
        isError: false,
      });
      opts.onAgentEvent({
        stream: "tool",
        data: {
          phase: "result",
          name: "openclawcontainer_exec",
          toolCallId: "c1",
          isError: false,
        },
      });
      return { payloads: [{ text: "done" }], meta: { durationMs: 5 } };
    });
    api.runtime.agent = {
      defaults: { provider: "openrouter", model: "test-model" },
      resolveAgentWorkspaceDir: vi.fn(() => "/workspace/test"),
      resolveAgentDir: vi.fn(() => "/profile/agents/apex/agent"),
      session: { resolveStorePath: () => "/tmp/apex/sessions/sessions.json", patchSessionEntry: async ({fallbackEntry}: any) => fallbackEntry },
      runEmbeddedAgent,
    };

    await runAgent({
      api,
      agentId: "apex",
      sessionId: "linear-impl-CORE-10",
      issueIdentifier: "CORE-10",
      message: "implement",
      streaming: { linearApi: { emitActivity } as any, agentSessionId: "linear-session" },
    });

    expect(emitActivity).toHaveBeenNthCalledWith(
      1,
      "linear-session",
      {
        type: "thought",
        body: "The ticket context is loaded; I’m checking the active branch next.",
      },
      undefined,
    );
    expect(emitActivity).toHaveBeenNthCalledWith(
      2,
      "linear-session",
      {
        type: "action",
        action: "Shell",
        parameter: "git status --short",
      },
      { ephemeral: true },
    );
    expect(emitActivity).toHaveBeenNthCalledWith(
      3,
      "linear-session",
      expect.objectContaining({
        type: "action",
        action: "Shell",
        parameter: "git status --short",
        result: "clean",
      }),
      undefined,
    );
  });

  it("emits thinking + tool cards EPHEMERALLY when streaming.ephemeralActivity is set (conversational)", async () => {
    const api = createApi() as any;
    const emitActivity = vi.fn().mockResolvedValue(undefined);
    const runEmbeddedAgent = vi.fn().mockImplementation(async (opts: any) => {
      opts.onAgentEvent({ stream: "assistant", data: { text: "Let me check the Redis config." } });
      opts.onAgentEvent({ stream: "tool", data: { phase: "start", name: "container_exec", toolCallId: "c1", args: { command: "cat redis" } } });
      opts.onAgentEvent({ stream: "tool", data: { phase: "result", name: "container_exec", toolCallId: "c1", isError: false } });
      return { payloads: [{ text: "done" }], meta: { durationMs: 5 } };
    });
    api.runtime.agent = {
      defaults: { provider: "openrouter", model: "test-model" },
      resolveAgentWorkspaceDir: vi.fn(() => "/workspace/test"),
      resolveAgentDir: vi.fn(() => "/profile/agents/apex/agent"),
      session: { resolveStorePath: () => "/tmp/main/sessions/sessions.json", patchSessionEntry: async ({fallbackEntry}: any) => fallbackEntry },
      runEmbeddedAgent,
    };

    await runAgent({
      api,
      agentId: "main",
      sessionId: "linear-session-conv",
      issueIdentifier: "CORE-9",
      message: "@lilagent status?",
      streaming: { linearApi: { emitActivity } as any, agentSessionId: "linear-session", ephemeralActivity: true },
    });

    // thinking thought + tool result are ephemeral (they vanish on the reply)
    expect(emitActivity).toHaveBeenNthCalledWith(
      1, "linear-session",
      { type: "thought", body: "Let me check the Redis config." },
      { ephemeral: true },
    );
    const resultCall = emitActivity.mock.calls.find((c: any[]) => c[1]?.type === "action" && c[1]?.result !== undefined);
    expect(resultCall?.[2]).toEqual({ ephemeral: true });
  });

  it("pretty-prints JSON and caps oversized values", () => {
    expect(formatToolActivityValue('{"a":1}', 100)).toBe('{\n  "a": 1\n}');
    expect(formatToolActivityValue("abcdefgh", 4)).toContain("abcd\n…(4 more characters)");
  });

  it("formats search and generic tool activities for Linear", () => {
    expect(formatToolActivityTitle("container_search_code")).toBe("Search Code");
    expect(formatToolActivityParameter("container_search_code", {
      query: "where are webhook events routed?",
      repo: "openclaw-linear-plugin",
      limit: 5,
    })).toBe("where are webhook events routed?");

    expect(formatToolActivityTitle("openclawcontainer_exec")).toBe("Shell");
    expect(formatToolActivityParameter("openclawcontainer_exec", {
      command: "npm test",
      workdir: "/work/repo",
    })).toBe("npm test");
    expect(formatToolActivityResult("openclawcontainer_exec", {
      stdout: "all tests passed",
      exitCode: 0,
    }, false)).toBe("all tests passed");

    expect(formatToolActivityTitle("container_read_file")).toBe("Container Read File");
    expect(formatToolActivityTitle("fetch_pr-details-v2")).toBe("Fetch Pr Details V2");
    expect(formatToolActivityTitle("Intercom.search Conversations")).toBe(
      "[Intercom] Search Conversations",
    );
    expect(formatToolActivityTitle("intercom.list_companies")).toBe(
      "[Intercom] List Companies",
    );
    expect(formatToolActivityParameter("container_read_file", {
      path: "src/agent/agent.ts",
      repo: "openclaw-linear-plugin",
    })).toBe('{\n  "path": "src/agent/agent.ts",\n  "repo": "openclaw-linear-plugin"\n}');
  });

  it("extracts shell output from OpenClaw's structured tool result", () => {
    expect(formatToolActivityResult("container_exec", {
      content: [{
        type: "text",
        text: JSON.stringify({ success: true, exitCode: 0, stdout: "line one\nline two", stderr: "" }),
      }],
      details: { success: true, exitCode: 0, stdout: "line one\nline two", stderr: "" },
    }, false)).toBe("line one\nline two");
    expect(formatToolActivityResult("container_exec", {
      success: false,
      exitCode: 1,
      stdout: "",
      stderr: "command failed",
    }, true)).toBe("Failed\n\ncommand failed");
  });

  it("opts into the Codex harness, binds the stable session, and emits native input as elicitation", async () => {
    const api = createApi() as any;
    api.pluginConfig = {
      enableCodexHarnessSteering: true,
      codexHarnessModel: "openai/gpt-5.3-codex",
    };
    const emitActivity = vi.fn().mockResolvedValue(undefined);
    const patchSessionEntry = vi.fn(({fallbackEntry}) => Promise.resolve(fallbackEntry));
    const runEmbeddedAgent = vi.fn().mockImplementation(async (opts: any) => {
      await opts.onBlockReply({ text: "Codex needs input:\n1. Use migration A\n2. Use migration B" });
      return { payloads: [{ text: "done" }], meta: { durationMs: 10 } };
    });
    api.runtime.agent = {
      resolveAgentWorkspaceDir: vi.fn(() => "/workspace/apex"),
      resolveAgentDir: vi.fn(() => "/profile/agents/apex/agent"),
      defaults: { provider: "openrouter", model: "test-model" },
      session: { resolveStorePath: () => "/profile/agents/apex/agent/openclaw-agent.sqlite", patchSessionEntry },
      runEmbeddedAgent,
    };

    const result = await runAgent({
      api,
      agentId: "apex",
      sessionId: "linear-apex-CORE-1-0",
      message: "review",
      abortKey: "issue-1",
      streaming: { linearApi: { emitActivity } as any, agentSessionId: "linear-session-1" },
    });

    expect(result.success).toBe(true);
    expect(runEmbeddedAgent).toHaveBeenCalledWith(expect.objectContaining({
      sessionKey: "agent:apex:linear:direct:linear-session-1",
      sessionTarget: {
        agentId: "apex",
        sessionId: "linear-apex-CORE-1-0",
        sessionKey: "agent:apex:linear:direct:linear-session-1",
        storePath: "/profile/agents/apex/agent/openclaw-agent.sqlite",
      },
      agentHarnessRuntimeOverride: "codex",
      provider: "openai",
      model: "gpt-5.3-codex",
    }));
    expect(patchSessionEntry).toHaveBeenCalledWith(expect.objectContaining({
      sessionKey: "agent:apex:linear:direct:linear-session-1",
      fallbackEntry: expect.objectContaining({
        sessionId: "linear-apex-CORE-1-0",
        agentRuntimeOverride: "codex",
      }),
    }));
    expect(emitActivity).toHaveBeenCalledWith(
      "linear-session-1",
      {
        type: "elicitation",
        body: "Codex needs input:\n1. Use migration A\n2. Use migration B",
      },
      undefined,
    );
  });
});
