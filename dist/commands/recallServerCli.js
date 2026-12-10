/**
 * node "<plugin>/dist/commands/recallServerCli.js" "<pluginDataDir>"
 *
 * Started detached, by the SessionStart hook (recallWarmCli.ts) or by the
 * first prompt that finds nobody listening (proactiveRecallCli.ts). Never
 * started by hand. See recallServer.ts for what it is and why.
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defaultLocalConfigPath } from "../config/config.js";
import { RecallEngine } from "./recallEngine.js";
import { startRecallServer } from "./recallServer.js";
import { clearRecallServerStatus, logRecallServer, pluginVersion, recallEndpoint, recallKey, writeRecallServerStatus, } from "./recallEndpoint.js";
async function main() {
    const [pluginDataDir] = process.argv.slice(2);
    if (!pluginDataDir || !existsSync(defaultLocalConfigPath(pluginDataDir)))
        return;
    const log = (message) => logRecallServer(pluginDataDir, message);
    process.on("uncaughtException", (err) => {
        log(`arrêt sur erreur : ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
    });
    const version = pluginVersion(fileURLToPath(new URL("../../", import.meta.url)));
    const engine = new RecallEngine(pluginDataDir);
    const running = await startRecallServer({
        endpoint: recallEndpoint(pluginDataDir, version),
        key: recallKey(pluginDataDir),
        handler: engine,
        log,
        onIdle: () => process.exit(0),
    });
    if (!running)
        return; // another server already answers on this channel
    const startedAt = new Date();
    process.on("exit", () => clearRecallServerStatus(pluginDataDir));
    writeRecallServerStatus(pluginDataDir, { pid: process.pid, version, startedAt: startedAt.toISOString(), readyAt: null });
    log(`démarré (version ${version})`);
    try {
        await engine.warm();
    }
    catch (err) {
        // Missing dependencies, unreadable index: a server that cannot warm up
        // would answer nothing for an hour. Leave, the next prompt starts anew.
        log(`préchauffage en échec, arrêt : ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
    }
    const readyAt = new Date();
    writeRecallServerStatus(pluginDataDir, { pid: process.pid, version, startedAt: startedAt.toISOString(), readyAt: readyAt.toISOString() });
    log(`prêt en ${readyAt.getTime() - startedAt.getTime()} ms`);
}
void main();
//# sourceMappingURL=recallServerCli.js.map