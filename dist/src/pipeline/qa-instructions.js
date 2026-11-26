/** Canonical heading used for human QA guidance in Littledata tickets. */
export const QA_INSTRUCTIONS_HEADING = "## QA Instructions";
const ATX_HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const QA_HEADING = /^QA(?:\s+Instructions?)?\s*$/i;
const FENCED_MARKDOWN = /^```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/i;
/** Remove every existing QA section while retaining all unrelated issue text. */
export function removeQaInstructions(description) {
    const lines = (description ?? "").replace(/\r\n/g, "\n").split("\n");
    const kept = [];
    let skippedHeadingLevel;
    for (const line of lines) {
        const heading = ATX_HEADING.exec(line.trim());
        if (skippedHeadingLevel !== undefined) {
            if (heading && heading[1].length <= skippedHeadingLevel) {
                skippedHeadingLevel = undefined;
            }
            else {
                continue;
            }
        }
        if (heading && QA_HEADING.test(heading[2].trim())) {
            skippedHeadingLevel = heading[1].length;
            continue;
        }
        kept.push(line);
    }
    return kept.join("\n").trim();
}
/**
 * Validate and normalize an LLM-authored Littledata QA section.
 * Categories are headings; every executable instruction must be an unchecked
 * checklist item so humans can record progress directly in Linear.
 */
export function normalizeQaInstructions(output) {
    let markdown = output.trim().replace(/\r\n/g, "\n");
    const fenced = FENCED_MARKDOWN.exec(markdown);
    if (fenced)
        markdown = fenced[1].trim();
    const lines = markdown.split("\n");
    if (lines[0]?.trim() !== QA_INSTRUCTIONS_HEADING) {
        throw new Error(`QA output must start with exactly "${QA_INSTRUCTIONS_HEADING}"`);
    }
    const categories = [];
    let current;
    for (const rawLine of lines.slice(1)) {
        const line = rawLine.trim();
        if (!line)
            continue;
        const category = /^###\s+(.+?)\s*$/.exec(line);
        if (category) {
            current = { name: category[1].trim(), items: [] };
            if (!current.name)
                throw new Error("QA category names cannot be empty");
            categories.push(current);
            continue;
        }
        if (/^#{1,2}\s+/.test(line)) {
            throw new Error("QA output must contain only one top-level QA Instructions section");
        }
        if (!current)
            throw new Error("QA checklist items must be grouped under a ### category");
        const item = /^- \[ \]\s+(.+)$/.exec(line);
        if (!item) {
            if (/^- \[[xX]\]/.test(line)) {
                throw new Error("QA checklist items must be unchecked");
            }
            throw new Error("Every QA category entry must use an unchecked `- [ ]` checkbox");
        }
        const text = item[1].trim();
        if (text.length < 12)
            throw new Error("QA checklist items must be concrete and observable");
        current.items.push(text);
    }
    if (!categories.length)
        throw new Error("QA output must contain at least one ### category");
    if (categories.length > 10)
        throw new Error("QA output must contain at most 10 categories");
    for (const category of categories) {
        if (!category.items.length) {
            throw new Error(`QA category "${category.name}" must contain at least one checkbox`);
        }
    }
    return [
        QA_INSTRUCTIONS_HEADING,
        ...categories.flatMap((category) => [
            "",
            `### ${category.name}`,
            ...category.items.map((item) => `- [ ] ${item}`),
        ]),
    ].join("\n").trim();
}
/** Replace any prior QA section and append the validated section at body end. */
export function appendQaInstructions(description, qaInstructions) {
    const base = removeQaInstructions(description);
    const qa = normalizeQaInstructions(qaInstructions);
    return [base, qa].filter(Boolean).join("\n\n").trim();
}
/** Whether the issue body ends with a structurally valid QA section. */
export function hasTerminalQaInstructions(description) {
    const body = (description ?? "").trim();
    const index = body.lastIndexOf(QA_INSTRUCTIONS_HEADING);
    if (index < 0)
        return false;
    try {
        const qa = normalizeQaInstructions(body.slice(index));
        return body.endsWith(qa);
    }
    catch {
        return false;
    }
}
