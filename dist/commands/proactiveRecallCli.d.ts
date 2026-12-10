/**
 * node "${CLAUDE_PLUGIN_ROOT}/dist/commands/proactiveRecallCli.js" "${CLAUDE_PLUGIN_DATA}"
 *
 * Invoked by the UserPromptSubmit hook. Reads the hook's stdin JSON payload
 * for `prompt`, asks the resident recall server (recallServer.ts) and prints
 * the hook output schema on stdout. An empty `{}` (no additionalContext) is
 * a normal no-op: short prompts, absent local-config, or a clean-scoring
 * corpus all legitimately produce nothing.
 *
 * Same fail-silent contract as postCompactCli.ts: any failure here degrades
 * to printing `{}`, and the session is never blocked by a recall attempt.
 * Since 10/12/2026 this process does none of the recall's work: it only
 * talks to the server, starting it when nobody answers. It imports nothing
 * heavy, see recallEndpoint.ts.
 */
export {};
