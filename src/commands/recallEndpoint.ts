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

import { createHash, createHmac, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const KEY_FILE = "recall-server.key";
const STATUS_FILE = "recall-server.json";
const LOG_FILE = "recall-server.log";
/** A Unix socket path longer than this fails to bind on macOS (104 bytes). */
const MAX_SOCKET_PATH_BYTES = 100;
const MAX_LOG_BYTES = 1024 * 1024;

export function recallKey(pluginDataDir: string): string {
  const path = join(pluginDataDir, KEY_FILE);
  try {
    writeFileSync(path, randomBytes(16).toString("hex"), { flag: "wx", mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  return readFileSync(path, "utf8").trim();
}

/** Drops the key: the next hook draws a new one, hence a new channel name. */
export function rotateRecallKey(pluginDataDir: string): void {
  rmSync(join(pluginDataDir, KEY_FILE), { force: true });
}

/** What the real server answers to `nonce`, and nobody without the key can. */
export function recallProof(key: string, nonce: string): string {
  return createHmac("sha256", key).update(nonce).digest("hex");
}

export function recallEndpoint(pluginDataDir: string, version: string, platform: NodeJS.Platform = process.platform): string {
  const id = createHash("sha256")
    .update(`${recallKey(pluginDataDir)}\0${version}\0${resolve(pluginDataDir)}`)
    .digest("hex")
    .slice(0, 24);
  if (platform === "win32") return `\\\\.\\pipe\\synapse-recall-${id}`;
  const inDataDir = join(pluginDataDir, `recall-${id.slice(0, 16)}.sock`);
  return Buffer.byteLength(inDataDir) <= MAX_SOCKET_PATH_BYTES ? inDataDir : join(tmpdir(), `synapse-recall-${id.slice(0, 16)}.sock`);
}

/** The plugin version, read from the package.json at the plugin root. */
export function pluginVersion(pluginRoot: string): string {
  try {
    const { version } = JSON.parse(readFileSync(join(pluginRoot, "package.json"), "utf8")) as { version?: unknown };
    return typeof version === "string" ? version : "unknown";
  } catch {
    return "unknown";
  }
}

export interface RecallServerStatus {
  pid: number;
  version: string;
  startedAt: string;
  /** Null while the model, the index and the corpus are still loading. */
  readyAt: string | null;
}

export function recallServerStatusPath(pluginDataDir: string): string {
  return join(pluginDataDir, STATUS_FILE);
}

export function writeRecallServerStatus(pluginDataDir: string, status: RecallServerStatus): void {
  const path = recallServerStatusPath(pluginDataDir);
  writeFileSync(`${path}.tmp`, JSON.stringify(status), "utf8");
  renameSync(`${path}.tmp`, path);
}

/** Null when there is no status, or when it was left by a server that was
 *  killed without cleaning up (its process no longer exists). */
export function readRecallServerStatus(pluginDataDir: string): RecallServerStatus | null {
  try {
    const status = JSON.parse(readFileSync(recallServerStatusPath(pluginDataDir), "utf8")) as RecallServerStatus;
    return isAlive(status.pid) ? status : null;
  } catch {
    return null;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Removes the status file only if it still describes this process: a
 *  server that exits must not erase the file of the one that replaced it. */
export function clearRecallServerStatus(pluginDataDir: string, pid: number = process.pid): void {
  try {
    const status = JSON.parse(readFileSync(recallServerStatusPath(pluginDataDir), "utf8")) as RecallServerStatus;
    if (status.pid === pid) rmSync(recallServerStatusPath(pluginDataDir), { force: true });
  } catch {
    // Nothing to clear.
  }
}

export function recallServerLogPath(pluginDataDir: string): string {
  return join(pluginDataDir, LOG_FILE);
}

/** One dated line per event. Rotated at 1 MB into recall-server.log.old, so
 *  a server running for months cannot fill the disk. Never throws. */
export function logRecallServer(pluginDataDir: string, message: string, now: Date = new Date()): void {
  try {
    if (!existsSync(pluginDataDir)) return;
    const path = recallServerLogPath(pluginDataDir);
    if (existsSync(path) && statSync(path).size > MAX_LOG_BYTES) renameSync(path, `${path}.old`);
    appendFileSync(path, `${now.toISOString()} pid ${process.pid} ${message}\n`, "utf8");
  } catch {
    // The trace is a bonus: it must never break the server or the hook.
  }
}
