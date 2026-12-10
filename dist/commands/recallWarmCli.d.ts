/**
 * node "${CLAUDE_PLUGIN_ROOT}/dist/commands/recallWarmCli.js" "${CLAUDE_PLUGIN_DATA}"
 *
 * Asynchronous SessionStart hook: makes sure the recall server is up before
 * the first prompt, so that prompt does not pay for loading the model. Does
 * nothing when a server already answers. Prints nothing: what a SessionStart
 * hook prints lands in Claude's context.
 */
export {};
