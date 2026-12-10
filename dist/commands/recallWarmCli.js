/**
 * node "${CLAUDE_PLUGIN_ROOT}/dist/commands/recallWarmCli.js" "${CLAUDE_PLUGIN_DATA}"
 *
 * Asynchronous SessionStart hook: makes sure the recall server is up before
 * the first prompt, so that prompt does not pay for loading the model. Does
 * nothing when a server already answers. Prints nothing: what a SessionStart
 * hook prints lands in Claude's context.
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defaultLocalConfigPath } from "../config/config.js";
import { isListening, startDetached } from "./recallClient.js";
import { pluginVersion, recallEndpoint, recallKey, recallServerRecentlyFailed } from "./recallEndpoint.js";
async function main() {
    const [pluginDataDir] = process.argv.slice(2);
    if (!pluginDataDir || !existsSync(defaultLocalConfigPath(pluginDataDir)))
        return;
    if (recallServerRecentlyFailed(pluginDataDir))
        return;
    const version = pluginVersion(fileURLToPath(new URL("../../", import.meta.url)));
    const endpoint = recallEndpoint(pluginDataDir, version, recallKey(pluginDataDir));
    if (await isListening(endpoint, 500))
        return;
    startDetached(fileURLToPath(new URL("./recallServerCli.js", import.meta.url)), [pluginDataDir], pluginDataDir);
}
void main()
    .catch(() => { })
    .finally(() => process.exit(0));
//# sourceMappingURL=recallWarmCli.js.map