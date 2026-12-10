/**
 * The resident recall server (10/12/2026).
 *
 * Measured on the pro workstation, 19/11 to 10/12: 632 recalls abandoned at
 * the 8 s deadline, about one human prompt in five. Not a contention
 * problem at heart: on a quiet machine the recall child took 4.4 to 8.2 s,
 * because each prompt started a new process that loaded transformers.js
 * (0.25 to 0.7 s), the tokenizer (0.75 to 1.75 s), the ONNX model (1.3 to
 * 4 s), then read the whole index and the whole corpus. A process that stays
 * pays all of that once.
 *
 * One server per workstation and plugin version, shared by every session.
 * It listens BEFORE loading anything (recallServerCli.ts imports the engine
 * only once listening), so a second server started at the same moment finds
 * the channel taken and leaves at once: the channel is the lock. It handles
 * one request at a time, and exits after IDLE_MS without a request, giving
 * its memory back.
 *
 * What a resident process must never do, and the guard for each:
 *  - stay wedged behind a recall that never ends: each request gets
 *    REQUEST_TIMEOUT_MS, then the next one goes;
 *  - compute for nobody: a request whose client already gave up is dropped;
 *  - live on broken: MAX_CONSECUTIVE_FAILURES failures or timeouts in a row
 *    and it calls onUnhealthy, so the next prompt starts a fresh one;
 *  - be kept alive by a silent connection: sockets idle for SOCKET_IDLE_MS
 *    are closed.
 */
import { type Server } from "node:net";
export declare const IDLE_MS: number;
/** Under the hook's 8 s budget: a later answer would reach nobody. */
export declare const REQUEST_TIMEOUT_MS = 7000;
export declare const MAX_CONSECUTIVE_FAILURES = 5;
export interface RecallHandler {
    recall(prompt: string): Promise<Record<string, string>>;
}
export interface RecallServerOptions {
    endpoint: string;
    /** The key of recallEndpoint.ts, to prove to each client who answers. */
    key: string;
    handler: RecallHandler;
    idleMs?: number;
    requestTimeoutMs?: number;
    maxConsecutiveFailures?: number;
    onIdle?: () => void;
    /** Called once, after too many failures in a row; the server is closed. */
    onUnhealthy?: () => void;
    log?: (message: string) => void;
}
export interface RunningRecallServer {
    server: Server;
    close(): Promise<void>;
}
/**
 * Resolves to null when another server already answers on `endpoint`. A Unix
 * socket file left by a server that died is removed and taken over; a
 * Windows named pipe disappears with its owner, so there is nothing to clean.
 */
export declare function startRecallServer(options: RecallServerOptions): Promise<RunningRecallServer | null>;
