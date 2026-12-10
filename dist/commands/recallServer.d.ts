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
 * It listens BEFORE loading anything, so a second server started at the
 * same moment finds the channel taken and leaves at once: the channel is
 * the lock. It handles one request at a time, and exits after IDLE_MS
 * without a request, giving its memory back.
 */
import { type Server } from "node:net";
export declare const IDLE_MS: number;
export interface RecallHandler {
    recall(prompt: string): Promise<Record<string, string>>;
}
export interface RecallServerOptions {
    endpoint: string;
    /** The key of recallEndpoint.ts, to prove to each client who answers. */
    key: string;
    handler: RecallHandler;
    idleMs?: number;
    onIdle?: () => void;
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
