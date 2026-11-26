import { describe, expect, it } from "vitest";
import { LINEAR_AGENT_SCOPES, resolveLinearAgentScopes } from "./auth.js";

describe("Linear agent OAuth scopes", () => {
  it("makes the coding app assignable without exposing it in mention surfaces", () => {
    const scopes = LINEAR_AGENT_SCOPES.split(",");

    expect(scopes).toContain("app:assignable");
    expect(scopes).not.toContain("app:mentionable");
  });

  it("uses the configured per-profile scope set", () => {
    expect(resolveLinearAgentScopes({
      linearOAuthScopes: [
        "read",
        "write",
        "app:assignable",
        "app:mentionable",
      ],
    })).toEqual([
      "read",
      "write",
      "app:assignable",
      "app:mentionable",
    ]);
  });

  it("trims, deduplicates, and falls back from an empty configured set", () => {
    expect(resolveLinearAgentScopes({
      linearOAuthScopes: ["read", " read ", "app:mentionable"],
    })).toEqual(["read", "app:mentionable"]);
    expect(resolveLinearAgentScopes({ linearOAuthScopes: [] })).toEqual(
      LINEAR_AGENT_SCOPES.split(","),
    );
  });
});
