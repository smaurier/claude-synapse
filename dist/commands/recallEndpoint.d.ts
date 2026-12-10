/**
 * Where the recall server listens, and what it leaves behind in the plugin's
 * data directory. Light on purpose: the UserPromptSubmit hook imports this,
 * and every millisecond it spends loading modules comes out of the recall's
 * budget.
 *
 * What the server answers is injected into Claude's context, and what the
 * hook sends is the user's prompt: nobody else may stand in for the server.
 * The channel name is derived from a random key kept in the plugin's data
 * directory (recall-server.key), which another account cannot read. That is
 * not enough on its own: Windows lists every named pipe to every account, so
 * a name seen once could be taken over after the server exits. The hook
 * therefore sends a nonce first and sends the prompt only once the other end
 * has answered with the nonce's HMAC under the key (recallProof). A failed
 * proof rotates the key, so the next channel name is unknown again.
 *
 * The plugin version is part of the name too, so a session opened after an
 * update talks to a server of its own version, never to one left running by
 * the previous version.
 */
/** No new server within this window after one gave up (recallServerCli). */
export declare const RESTART_COOLDOWN_MS = 60000;
/** The key, or null when there is none (yet, or any more). Never creates it. */
export declare function readRecallKey(pluginDataDir: string): string | null;
/**
 * The key, created on first use. Written whole to a temporary file then
 * linked into place, which fails if the key already exists: a concurrent
 * reader never sees a half-written key, and two first uses agree on one.
 * Read ONCE per process and passed around (recallEndpoint, recallProof):
 * reading it twice would let a rotation in between pair a channel name
 * with the wrong key.
 */
export declare function recallKey(pluginDataDir: string): string;
/** Drops the key: the next hook draws a new one, hence a new channel name. */
export declare function rotateRecallKey(pluginDataDir: string): void;
/** What the real server answers to `nonce`, and nobody without the key can.
 *  Labelled, so this HMAC can never be mistaken for another use of the key. */
export declare function recallProof(key: string, nonce: string): string;
/** Remembers that a server gave up, so hooks wait RESTART_COOLDOWN_MS
 *  before starting another instead of paying a doomed start per prompt. */
export declare function markRecallServerFailure(pluginDataDir: string, now?: Date): void;
export declare function recallServerRecentlyFailed(pluginDataDir: string, now?: number): boolean;
export declare function recallEndpoint(pluginDataDir: string, version: string, key: string, platform?: NodeJS.Platform): string;
/** The plugin version, read from the package.json at the plugin root. */
export declare function pluginVersion(pluginRoot: string): string;
export interface RecallServerStatus {
    pid: number;
    version: string;
    startedAt: string;
    /** Null while the model, the index and the corpus are still loading. */
    readyAt: string | null;
}
export declare function recallServerStatusPath(pluginDataDir: string): string;
export declare function writeRecallServerStatus(pluginDataDir: string, status: RecallServerStatus): void;
/** Null when there is no status, or when it was left by a server that was
 *  killed without cleaning up (its process no longer exists). */
export declare function readRecallServerStatus(pluginDataDir: string): RecallServerStatus | null;
/** Removes the status file only if it still describes this process: a
 *  server that exits must not erase the file of the one that replaced it. */
export declare function clearRecallServerStatus(pluginDataDir: string, pid?: number): void;
export declare function recallServerLogPath(pluginDataDir: string): string;
/** One dated line per event. Rotated at 1 MB into recall-server.log.old, so
 *  a server running for months cannot fill the disk. Never throws. */
export declare function logRecallServer(pluginDataDir: string, message: string, now?: Date): void;
