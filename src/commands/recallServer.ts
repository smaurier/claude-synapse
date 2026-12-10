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

import { createConnection, createServer, type Server, type Socket } from "node:net";
import { chmodSync, rmSync } from "node:fs";
import { recallProof } from "./recallEndpoint.js";

export const IDLE_MS = 60 * 60 * 1000;
const MAX_REQUEST_BYTES = 1024 * 1024;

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

function parseNonce(line: string): string | null {
  try {
    const { nonce } = JSON.parse(line) as { nonce?: unknown };
    return typeof nonce === "string" && nonce.length > 0 && nonce.length <= 128 ? nonce : null;
  } catch {
    return null;
  }
}

function isAlive(endpoint: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(endpoint);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

function listen(server: Server, endpoint: string): Promise<NodeJS.ErrnoException | null> {
  return new Promise((resolve) => {
    const onError = (err: NodeJS.ErrnoException): void => resolve(err);
    server.once("error", onError);
    server.listen(endpoint, () => {
      server.off("error", onError);
      resolve(null);
    });
  });
}

/**
 * Resolves to null when another server already answers on `endpoint`. A Unix
 * socket file left by a server that died is removed and taken over; a
 * Windows named pipe disappears with its owner, so there is nothing to clean.
 */
export async function startRecallServer(options: RecallServerOptions): Promise<RunningRecallServer | null> {
  const log = options.log ?? ((): void => {});
  const idleMs = options.idleMs ?? IDLE_MS;
  let queue: Promise<unknown> = Promise.resolve();
  let idleTimer: NodeJS.Timeout | undefined;

  // Per connection: first line {nonce} answered with its proof at once,
  // second line {prompt} queued behind the other prompts (recallClient.ts).
  const server = createServer((socket: Socket) => {
    armIdle();
    let received = "";
    let proofSent = false;
    socket.on("error", () => {});
    socket.on("data", (chunk: Buffer) => {
      received += chunk.toString("utf8");
      if (received.length > MAX_REQUEST_BYTES) {
        socket.end(`${JSON.stringify({ output: {}, error: "requête trop longue" })}\n`);
        received = "";
        return;
      }
      for (let end = received.indexOf("\n"); end !== -1; end = received.indexOf("\n")) {
        const line = received.slice(0, end);
        received = received.slice(end + 1);
        if (proofSent) {
          queue = queue.then(() => answer(socket, line));
          return;
        }
        const nonce = parseNonce(line);
        if (nonce === null) {
          socket.end(`${JSON.stringify({ output: {}, error: "poignée de main attendue" })}\n`);
          return;
        }
        socket.write(`${JSON.stringify({ proof: recallProof(options.key, nonce) })}\n`);
        proofSent = true;
      }
    });
  });

  async function answer(socket: Socket, line: string): Promise<void> {
    let response: { output: Record<string, string>; error?: string };
    const startedAt = Date.now();
    try {
      const { prompt } = JSON.parse(line) as { prompt?: unknown };
      response = { output: await options.handler.recall(typeof prompt === "string" ? prompt : "") };
      log(`rappel servi en ${Date.now() - startedAt} ms`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      response = { output: {}, error: message };
      log(`rappel en échec après ${Date.now() - startedAt} ms : ${message}`);
    }
    if (!socket.destroyed) socket.end(`${JSON.stringify(response)}\n`);
    armIdle();
  }

  function armIdle(): void {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      log(`arrêt après ${Math.round(idleMs / 60000)} min sans requête`);
      void close().then(() => options.onIdle?.());
    }, idleMs);
  }

  async function close(): Promise<void> {
    if (idleTimer) clearTimeout(idleTimer);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  let error = await listen(server, options.endpoint);
  if (error?.code === "EADDRINUSE" && process.platform !== "win32" && !(await isAlive(options.endpoint))) {
    rmSync(options.endpoint, { force: true });
    error = await listen(server, options.endpoint);
  }
  if (error?.code === "EADDRINUSE") return null;
  if (error) throw error;
  // A Unix socket is a file: only this account may connect. (A named pipe
  // is protected by its unguessable name, see recallEndpoint.ts.)
  if (process.platform !== "win32") chmodSync(options.endpoint, 0o600);
  armIdle();
  return { server, close };
}
