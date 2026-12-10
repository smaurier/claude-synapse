/**
 * The hook's side of the recall: ask the resident server, start it if
 * nobody answers, give up at the deadline. Imports nothing heavier than
 * node:net, see recallEndpoint.ts for why.
 */
import { type RecallServerStatus } from "./recallEndpoint.js";
export type RecallFailure = "injoignable" | "trop lent" | "non authentifié" | "coupé";
export interface RecallAnswer {
    output: Record<string, string>;
    /** Absent when the server answered in time. */
    failure?: RecallFailure;
    /** True when this call had to start the server. */
    startedServer: boolean;
}
export interface RequestRecallOptions {
    endpoint: string;
    /** The key of recallEndpoint.ts: the server must prove it holds it. */
    key: string;
    prompt: string;
    /** Milliseconds left before the hook must answer. */
    budgetMs: number;
    /** Starts the server, detached. Called at most once per request. */
    startServer: () => void;
    /** Pause between two connection attempts while the server starts. */
    retryMs?: number;
    now?: () => number;
}
/** True when something accepts connections on `endpoint` within `timeoutMs`. */
export declare function isListening(endpoint: string, timeoutMs: number): Promise<boolean>;
/**
 * Never throws and never outlives `budgetMs` by more than a timer tick. A
 * server that answers with an error, or with something unreadable, yields
 * `{}` without counting as a failure: same fail-silent contract as before.
 */
export declare function requestRecall(options: RequestRecallOptions): Promise<RecallAnswer>;
/** Starts `serverScript` with `args`, detached from the hook: the hook exits
 *  in milliseconds, the server stays until it has been idle long enough.
 *  `cwd` matters on Windows: a process holds its working directory, and the
 *  hook's is the user's project, which could then not be renamed or deleted
 *  for as long as the server lives. */
export declare function startDetached(serverScript: string, args: string[], cwd: string): void;
/** Why the recall was abandoned, in the words of recall-timeouts.log. */
export declare function describeFailure(answer: RecallAnswer, status: RecallServerStatus | null, coolingDown?: boolean): string;
