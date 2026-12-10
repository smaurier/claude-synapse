/**
 * Which prompts are worth a recall at all. Kept apart from proactiveRecall.ts
 * so that the UserPromptSubmit hook can answer a short prompt without loading
 * anything else.
 *
 * MIN_PROMPT_WORDS 5 : bare acronyms ("RGAA", "LEP") are handled better by
 * /brain-search (explicit, user-driven) than by a silent pre-inject; short
 * prompts correlate with navigation commands and skill invocations, not
 * content questions.
 */
export const MIN_PROMPT_WORDS = 5;
export function shouldSkip(prompt) {
    return prompt.trim().split(/\s+/).filter(Boolean).length < MIN_PROMPT_WORDS;
}
//# sourceMappingURL=recallPrompt.js.map