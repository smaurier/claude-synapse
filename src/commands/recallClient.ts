/**
 * The hook's side of the recall: ask the resident server, start it if
 * nobody answers, give up at the deadline. Imports nothing heavier than
 * node:net, see recallEndpoint.ts for why.
 */

import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { recallProof, type RecallServerStatus } from "./recallEndpoint.js";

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

const MAX_RESPONSE_BYTES = 1024 * 1024;

function connect(endpoint: string, timeoutMs: number): Promise<Socket | null> {
  return new Promise((resolve) => {
    const socket = createConnection(endpoint);
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(null);
    }, Math.max(0, timeoutMs));
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("error", () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(null);
    });
  });
}

type Exchange = { output: Record<string, string> } | { failure: RecallFailure };

/** Nonce, proof, then the prompt, then the answer: the prompt never leaves
 *  before the other end has proven it holds the key (recallEndpoint.ts). */
function exchange(socket: Socket, key: string, prompt: string, timeoutMs: number): Promise<Exchange> {
  return new Promise((resolve) => {
    const nonce = randomBytes(16).toString("hex");
    let received = "";
    let proven = false;
    let settled = false;
    const settle = (value: Exchange): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => settle({ failure: "trop lent" }), Math.max(0, timeoutMs));
    socket.on("data", (chunk: Buffer) => {
      received += chunk.toString("utf8");
      if (received.length > MAX_RESPONSE_BYTES) return settle({ output: {} });
      for (let end = received.indexOf("\n"); end !== -1 && !settled; end = received.indexOf("\n")) {
        const line = received.slice(0, end);
        received = received.slice(end + 1);
        let message: { proof?: unknown; output?: Record<string, string> };
        try {
          message = JSON.parse(line) as typeof message;
        } catch {
          // Garbled, not forged: no key rotation for a line nobody signed.
          return settle(proven ? { output: {} } : { failure: "injoignable" });
        }
        if (!proven) {
          // A readable answer that is not the proof: someone else is there.
          if (!isProof(message.proof, recallProof(key, nonce))) return settle({ failure: "non authentifié" });
          proven = true;
          socket.write(`${JSON.stringify({ prompt })}\n`);
        } else {
          return settle({ output: message.output ?? {} });
        }
      }
    });
    // Lost before the proof: no answer, not an impostor. Lost after it: the
    // server dropped the request (it gave up on it, or exited).
    socket.on("error", () => settle({ failure: proven ? "coupé" : "injoignable" }));
    socket.on("close", () => settle({ failure: proven ? "coupé" : "injoignable" }));
    socket.write(`${JSON.stringify({ nonce })}\n`);
  });
}

function isProof(received: unknown, expected: string): boolean {
  if (typeof received !== "string" || received.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(received), Buffer.from(expected));
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** True when something accepts connections on `endpoint` within `timeoutMs`. */
export async function isListening(endpoint: string, timeoutMs: number): Promise<boolean> {
  const socket = await connect(endpoint, timeoutMs);
  socket?.destroy();
  return socket !== null;
}

/**
 * Never throws and never outlives `budgetMs` by more than a timer tick. A
 * server that answers with an error, or with something unreadable, yields
 * `{}` without counting as a failure: same fail-silent contract as before.
 */
export async function requestRecall(options: RequestRecallOptions): Promise<RecallAnswer> {
  const now = options.now ?? Date.now;
  const deadline = now() + options.budgetMs;
  const retryMs = options.retryMs ?? 100;
  let startedServer = false;

  for (;;) {
    const left = deadline - now();
    if (left <= 0) return { output: {}, failure: "injoignable", startedServer };
    const socket = await connect(options.endpoint, left);
    if (socket) {
      const result = await exchange(socket, options.key, options.prompt, deadline - now());
      return "failure" in result ? { output: {}, failure: result.failure, startedServer } : { output: result.output, startedServer };
    }
    if (!startedServer) {
      startedServer = true;
      try {
        options.startServer();
      } catch {
        return { output: {}, failure: "injoignable", startedServer };
      }
    }
    await pause(Math.min(retryMs, Math.max(0, deadline - now())));
  }
}

/** Starts `serverScript` with `args`, detached from the hook: the hook exits
 *  in milliseconds, the server stays until it has been idle long enough.
 *  `cwd` matters on Windows: a process holds its working directory, and the
 *  hook's is the user's project, which could then not be renamed or deleted
 *  for as long as the server lives. */
export function startDetached(serverScript: string, args: string[], cwd: string): void {
  const child = spawn(process.execPath, [serverScript, ...args], { cwd, detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => {});
  child.unref();
}

/** Why the recall was abandoned, in the words of recall-timeouts.log. */
export function describeFailure(answer: RecallAnswer, status: RecallServerStatus | null, coolingDown = false): string {
  if (answer.failure === "non authentifié") return "serveur non authentifié, clé renouvelée";
  if (answer.failure === "coupé") return "connexion coupée par le serveur";
  if (answer.failure === "injoignable" && coolingDown) return "serveur en échec récent, pas relancé";
  if (answer.failure === "injoignable") return answer.startedServer ? "serveur lancé, pas encore à l'écoute" : "serveur injoignable";
  return status && status.readyAt === null ? "serveur en chauffe" : "réponse trop lente";
}
