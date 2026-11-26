import { describe, expect, it } from "vitest";
import { buildProjectContext } from "./project-context.js";

describe("buildProjectContext", () => {
  it("returns an empty string without structural project config", () => {
    expect(buildProjectContext()).toBe("");
    expect(buildProjectContext({ unrelated: true })).toBe("");
  });

  it("renders the project name and base repository", () => {
    expect(
      buildProjectContext({
        projectName: "CallTelemetry",
        codexBaseRepo: "/work/calltelemetry",
      }),
    ).toBe(
      "## Project Context\nProject: CallTelemetry\nRepo: /work/calltelemetry",
    );
  });

  it("prefers the configured repository map over the base repository", () => {
    expect(
      buildProjectContext({
        codexBaseRepo: "/work/default",
        repos: { api: "/work/api", web: "/work/web" },
      }),
    ).toBe(
      "## Project Context\nRepos: api (/work/api), web (/work/web)",
    );
  });
});
