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
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defaultLocalConfigPath } from "../config/config.js";
import { describeFailure, requestRecall, startDetached } from "./recallClient.js";
import { recordRecallTimeout, RECALL_DEADLINE_MS, remainingBudgetMs } from "./recallDeadline.js";
import { pluginVersion, readRecallServerStatus, recallEndpoint, recallKey, recallServerRecentlyFailed, rotateRecallKey, } from "./recallEndpoint.js";
import { shouldSkip } from "./recallPrompt.js";
async function readStdin() {
    let data = "";
    for await (const chunk of process.stdin)
        data += chunk;
    return data;
}
async function main() {
    const [pluginDataDir] = process.argv.slice(2);
    if (!pluginDataDir) {
        console.log("{}");
        return;
    }
    try {
        const payload = JSON.parse(await readStdin());
        const prompt = typeof payload.prompt === "string" ? payload.prompt : "";
        if (shouldSkip(prompt) || !existsSync(defaultLocalConfigPath(pluginDataDir))) {
            console.log("{}");
            return;
        }
        // One read of the key for the channel name AND the proof: a rotation by
        // another session in between would otherwise pair them wrongly.
        const key = recallKey(pluginDataDir);
        const endpoint = recallEndpoint(pluginDataDir, pluginVersion(fileURLToPath(new URL("../../", import.meta.url))), key);
        const serverScript = fileURLToPath(new URL("./recallServerCli.js", import.meta.url));
        const coolingDown = recallServerRecentlyFailed(pluginDataDir);
        const answer = await requestRecall({
            endpoint,
            key,
            prompt,
            // Counted from this process's start, not from here: under load, node
            // itself can take seconds to boot, and that time is spent too.
            budgetMs: remainingBudgetMs(RECALL_DEADLINE_MS, process.uptime() * 1000),
            // A server that just gave up would give up again: not one start per prompt.
            startServer: () => {
                if (!coolingDown)
                    startDetached(serverScript, [pluginDataDir], pluginDataDir);
            },
        });
        // Someone else answers on the channel: a new key, hence a new name,
        // leaves the impostor behind (recallEndpoint.ts).
        if (answer.failure === "non authentifié")
            rotateRecallKey(pluginDataDir);
        if (answer.failure) {
            recordRecallTimeout(pluginDataDir, Math.round(process.uptime() * 1000), {
                reason: describeFailure(answer, readRecallServerStatus(pluginDataDir), coolingDown),
                sessionId: typeof payload.session_id === "string" ? payload.session_id : undefined,
            });
        }
        console.log(JSON.stringify(answer.output));
    }
    catch {
        console.log("{}");
    }
}
// process.exit et pas un simple retour : rien ne doit retenir le processus du
// hook une fois sa réponse écrite, le harnais attend sa fin.
void main().finally(() => process.exit(0));
//# sourceMappingURL=proactiveRecallCli.js.map