/**
 * Helpers for @LilReviewer mentions in Linear.
 *
 * A mention runs a review by default. Only a message that is clearly a
 * question about an earlier review, and does not ask for (another) review,
 * gets a read-only answer instead. When unsure, the review runs.
 */
const PR_URL = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/gi;
/** GitHub pull request URLs in a message, de-duplicated, in order. */
export function extractPullRequestUrls(text) {
    return [...new Set((text.match(PR_URL) ?? []).map((url) => url.replace(/\/$/, "")))];
}
const REVIEW_ASK = /\b(?:re-?review|review(?:\s+(?:it|this|again|the\s+pr|pr))?|re-?check|check\s+(?:it|this|again|the\s+pr)|look\s+(?:at|over)|take\s+(?:a|another)\s+look|approve|run\s+(?:it|the\s+review)|go\s+again|try\s+again|retry|again)\b/i;
const QUESTION_LEAD = /^(?:why|what|how|which|where|when|who|is|are|was|were|does|did|do|could\s+you\s+explain|can\s+you\s+explain|explain)\b/i;
/**
 * Whether a mention is only a question about a previous review.
 * @param message - the user's comment, with the @mention included or not
 * @returns true for a question that should get a read-only answer
 */
export function isReviewQuestion(message) {
    const text = message
        .replace(/@[\w.-]+/g, " ")
        .replace(PR_URL, " ")
        .replace(/\s+/g, " ")
        .trim();
    if (!text)
        return false;
    if (extractPullRequestUrls(message).length)
        return false;
    const asksForReview = REVIEW_ASK.test(text);
    const isQuestion = text.endsWith("?") || QUESTION_LEAD.test(text);
    if (!isQuestion)
        return false;
    // "Can you review this?" is a request phrased as a question; "why did you
    // request changes?" is a question about a past review.
    if (asksForReview && !/^(?:why|what|how|which|explain|could\s+you\s+explain|can\s+you\s+explain)\b/i.test(text)) {
        return false;
    }
    return true;
}
