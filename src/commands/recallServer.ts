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

import { createConnection, createServer, type Server, type Socket } from "node:net";
import { chmodSync, rmSync, statSync, writeFileSync } from "node:fs";
import { recallProof } from "./recallEndpoint.js";

export const IDLE_MS = 60 * 60 * 1000;
/** Under the hook's 8 s budget: a later answer would reach nobody. */
export const REQUEST_TIMEOUT_MS = 7_000;
export const MAX_CONSECUTIVE_FAILURES = 5;
const SOCKET_IDLE_MS = 15_000;
const MAX_REQUEST_BYTES = 1024 * 1024;
/** A takeover marker older than this was left by a server that died mid-way. */
const STALE_TAKEOVER_MS = 30_000;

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

function parseNonce(line: string): string | null {
  try {
    const { nonce } = JSON.parse(line) as { nonce?: unknown };
    return typeof nonce === "string" && nonce.length > 0 && nonce.length <= 128 ? nonce : null;
  } catch {
    return null;
  }
}

function isAlive(endpoint: string, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(endpoint);
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

function listen(server: Server, endpoint: string): Promise<NodeJS.ErrnoException | null> {
  return new Promise((resolve) => {
    const onError = (err: NodeJS.ErrnoException): void => resolve(err);
    server.once("error", onError);
    // A Unix socket is a file: created owner-only from the start, never
    // world-connectable for the moment between listen and a chmod.
    const previousUmask = process.platform === "win32" ? null : process.umask(0o177);
    server.listen(endpoint, () => {
      server.off("error", onError);
      resolve(null);
    });
    if (previousUmask !== null) process.umask(previousUmask);
  });
}

/** Only one process may remove a dead server's socket file: without this,
 *  two servers starting together could each remove the other's fresh one. */
function claimTakeover(endpoint: string): (() => void) | null {
  const marker = `${endpoint}.takeover`;
  try {
    if (Date.now() - statSync(marker).mtimeMs > STALE_TAKEOVER_MS) rmSync(marker, { force: true });
  } catch {
    // No marker: nothing to clear.
  }
  try {
    writeFileSync(marker, String(process.pid), { flag: "wx" });
    return () => rmSync(marker, { force: true });
  } catch {
    return null;
  }
}

const TIMED_OUT = Symbol("timed out");

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => (timer = setTimeout(() => resolve(TIMED_OUT), ms)));
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Resolves to null when another server already answers on `endpoint`. A Unix
 * socket file left by a server that died is removed and taken over; a
 * Windows named pipe disappears with its owner, so there is nothing to clean.
 */
export async function startRecallServer(options: RecallServerOptions): Promise<RunningRecallServer | null> {
  const log = options.log ?? ((): void => {});
  const idleMs = options.idleMs ?? IDLE_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const maxFailures = options.maxConsecutiveFailures ?? MAX_CONSECUTIVE_FAILURES;
  let queue: Promise<unknown> = Promise.resolve();
  let idleTimer: NodeJS.Timeout | undefined;
  let consecutiveFailures = 0;
  let closed = false;

  // Per connection: first line {nonce} answered with its proof at once,
  // second line {prompt} queued behind the other prompts (recallClient.ts).
  const server = createServer((socket: Socket) => {
    armIdle();
    socket.setTimeout(SOCKET_IDLE_MS, () => socket.destroy());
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
    // The client gave up while this waited in the queue: nobody to answer.
    if (socket.destroyed) return;
    let response: { output: Record<string, string>; error?: string };
    const startedAt = Date.now();
    try {
      const { prompt } = JSON.parse(line) as { prompt?: unknown };
      const output = await withTimeout(options.handler.recall(typeof prompt === "string" ? prompt : ""), requestTimeoutMs);
      if (output === TIMED_OUT) throw new Error(`délai de ${requestTimeoutMs} ms dépassé`);
      response = { output };
      consecutiveFailures = 0;
      log(`rappel servi en ${Date.now() - startedAt} ms`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      response = { output: {}, error: message };
      consecutiveFailures += 1;
      log(`rappel en échec après ${Date.now() - startedAt} ms : ${message}`);
    }
    if (!socket.destroyed) socket.end(`${JSON.stringify(response)}\n`);
    if (consecutiveFailures >= maxFailures && !closed) {
      log(`${consecutiveFailures} échecs d'affilée, arrêt pour laisser la place à un serveur neuf`);
      // Stop listening now, signal now: waiting for open connections to
      // drain first would leave the channel taken by a broken server.
      void close();
      options.onUnhealthy?.();
      return;
    }
    armIdle();
  }

  function armIdle(): void {
    if (closed) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      log(`arrêt après ${Math.round(idleMs / 60000)} min sans requête`);
      void close().then(() => options.onIdle?.());
    }, idleMs);
  }

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    if (idleTimer) clearTimeout(idleTimer);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  let error = await listen(server, options.endpoint);
  if (error?.code === "EADDRINUSE" && process.platform !== "win32" && !(await isAlive(options.endpoint))) {
    const release = claimTakeover(options.endpoint);
    if (release) {
      try {
        rmSync(options.endpoint, { force: true });
        error = await listen(server, options.endpoint);
      } finally {
        release();
      }
    }
  }
  if (error?.code === "EADDRINUSE") return null;
  if (error) throw error;
  if (process.platform !== "win32") chmodSync(options.endpoint, 0o600);
  armIdle();
  return { server, close };
}
