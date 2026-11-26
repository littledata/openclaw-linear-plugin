import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import type { LinearAgentApi } from "../api/linear-api.js";
import type { NotifyFn } from "../infra/notify.js";

/** Runtime dependencies shared by state-plan orchestration helpers. */
export interface HookContext {
  api: OpenClawPluginApi;
  linearApi: LinearAgentApi;
  notify: NotifyFn;
  pluginConfig?: Record<string, unknown>;
  configPath?: string;
}
