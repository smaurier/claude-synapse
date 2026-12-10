/**
 * node "<plugin>/dist/commands/recallServerCli.js" "<pluginDataDir>"
 *
 * Started detached, by the SessionStart hook (recallWarmCli.ts) or by the
 * first prompt that finds nobody listening (proactiveRecallCli.ts), with the
 * plugin's data directory as working directory. Never started by hand. See
 * recallServer.ts for what it is and why.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultLocalConfigPath } from "../config/config.js";
import { startRecallServer } from "./recallServer.js";
import { clearRecallServerStatus, logRecallServer, markRecallServerFailure, pluginVersion, readRecallKey, recallEndpoint, recallKey, writeRecallServerStatus, } from "./recallEndpoint.js";
const HEALTH_CHECK_MS = 60_000;
async function main() {
    const [pluginDataDir] = process.argv.slice(2);
    if (!pluginDataDir || !existsSync(defaultLocalConfigPath(pluginDataDir)))
        return;
    const log = (message) => logRecallServer(pluginDataDir, message);
    const giveUp = (why) => {
        log(why);
        markRecallServerFailure(pluginDataDir);
        process.exit(1);
    };
    process.on("uncaughtException", (err) => giveUp(`arrêt sur erreur : ${err instanceof Error ? err.message : String(err)}`));
    const pluginRoot = fileURLToPath(new URL("../../", import.meta.url));
    const version = pluginVersion(pluginRoot);
    const key = recallKey(pluginDataDir);
    // The engine and the embedding library load AFTER the channel is taken: a
    // second server started meanwhile finds it taken and leaves at once,
    // instead of paying seconds of imports first.
    let engine = null;
    const loadEngine = () => (engine ??= import("./recallEngine.js").then(({ RecallEngine }) => new RecallEngine(pluginDataDir, { log })));
    const running = await startRecallServer({
        endpoint: recallEndpoint(pluginDataDir, version, key),
        key,
        handler: { recall: async (prompt) => (await loadEngine()).recall(prompt) },
        log,
        onIdle: () => process.exit(0),
        onUnhealthy: () => giveUp("serveur arrêté après des échecs répétés"),
    });
    if (!running)
        return; // another server already answers on this channel
    const startedAt = new Date();
    process.on("exit", () => clearRecallServerStatus(pluginDataDir));
    writeRecallServerStatus(pluginDataDir, { pid: process.pid, version, startedAt: startedAt.toISOString(), readyAt: null });
    log(`démarré (version ${version})`);
    // Nobody can reach a server whose key was renewed (a later hook met an
    // impostor) or whose plugin version was removed: it would only hold memory.
    setInterval(() => {
        if (readRecallKey(pluginDataDir) !== key)
            giveUpQuietly("clé renouvelée");
        if (!existsSync(join(pluginRoot, "package.json")))
            giveUpQuietly("version du plugin retirée");
    }, HEALTH_CHECK_MS).unref();
    function giveUpQuietly(why) {
        log(`${why}, arrêt`);
        process.exit(0);
    }
    try {
        await (await loadEngine()).warm();
    }
    catch (err) {
        // Missing dependencies, a model that will not load: a server that cannot
        // warm up would answer nothing. The failure marker keeps hooks from
        // starting another one for a minute (RESTART_COOLDOWN_MS).
        giveUp(`préchauffage en échec, arrêt : ${err instanceof Error ? err.message : String(err)}`);
    }
    const readyAt = new Date();
    writeRecallServerStatus(pluginDataDir, { pid: process.pid, version, startedAt: startedAt.toISOString(), readyAt: readyAt.toISOString() });
    log(`prêt en ${readyAt.getTime() - startedAt.getTime()} ms`);
}
void main();
//# sourceMappingURL=recallServerCli.js.map