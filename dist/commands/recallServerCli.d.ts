/**
 * node "<plugin>/dist/commands/recallServerCli.js" "<pluginDataDir>"
 *
 * Started detached, by the SessionStart hook (recallWarmCli.ts) or by the
 * first prompt that finds nobody listening (proactiveRecallCli.ts), with the
 * plugin's data directory as working directory. Never started by hand. See
 * recallServer.ts for what it is and why.
 */
export {};
