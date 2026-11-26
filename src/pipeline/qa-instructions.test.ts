import { describe, expect, it } from "vitest";
import {
  appendQaInstructions,
  hasTerminalQaInstructions,
  normalizeQaInstructions,
  removeQaInstructions,
} from "./qa-instructions.js";

const QA = `## QA Instructions

### Functional behavior
- [ ] Submit an eligible order and confirm the order count increases once.
- [ ] Submit the same order again and confirm the count does not increase twice.

### Regression
- [ ] Process a non-order event and confirm its existing destination flow is unchanged.`;

describe("QA instructions", () => {
  it("accepts the category and checkbox convention used by current tickets", () => {
    expect(normalizeQaInstructions(`\`\`\`markdown\n${QA}\n\`\`\``)).toBe(QA);
  });

  it("requires every category to contain unchecked checkboxes", () => {
    expect(() => normalizeQaInstructions(
      "## QA Instructions\n\n### Functional behavior\nVerify the order count",
    )).toThrow("unchecked");
    expect(() => normalizeQaInstructions(
      "## QA Instructions\n\n### Functional behavior\n- [x] Verify the order count",
    )).toThrow("unchecked");
    expect(() => normalizeQaInstructions(
      "## QA Instructions\n\n### Functional behavior",
    )).toThrow("at least one checkbox");
  });

  it("moves a prior QA section to the end without dropping following sections", () => {
    const original = `Customer impact.\n\n## QA Instructions\n\n### Old\n- [ ] Check the old behavior in staging.\n\n## Links\n- Support thread`;
    const updated = appendQaInstructions(original, QA);
    expect(updated).toBe(`Customer impact.\n\n## Links\n- Support thread\n\n${QA}`);
    expect(updated.match(/## QA Instructions/g)).toHaveLength(1);
    expect(hasTerminalQaInstructions(updated)).toBe(true);
  });

  it("removes multiple QA sections and preserves non-QA headings", () => {
    const body = `Intro\n\n## QA\n### Old\n- [ ] Old check is still observable.\n\n## Context\nKeep me\n\n## QA Instructions\n### Old again\n- [ ] Another old check remains observable.`;
    expect(removeQaInstructions(body)).toBe("Intro\n\n## Context\nKeep me");
  });
});
