/**
 * The hook's side of the recall: ask the resident server, start it if
 * nobody answers, give up at the deadline. Imports nothing heavier than
 * node:net, see recallEndpoint.ts for why.
 */
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createConnection } from "node:net";
import { recallProof } from "./recallEndpoint.js";
const MAX_RESPONSE_BYTES = 1024 * 1024;
function connect(endpoint, timeoutMs) {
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
/** Nonce, proof, then the prompt, then the answer: the prompt never leaves
 *  before the other end has proven it holds the key (recallEndpoint.ts). */
function exchange(socket, key, prompt, timeoutMs) {
    return new Promise((resolve) => {
        const nonce = randomBytes(16).toString("hex");
        let received = "";
        let proven = false;
        let settled = false;
        const settle = (value) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            socket.destroy();
            resolve(value);
        };
        const timer = setTimeout(() => settle({ failure: "trop lent" }), Math.max(0, timeoutMs));
        socket.on("data", (chunk) => {
            received += chunk.toString("utf8");
            if (received.length > MAX_RESPONSE_BYTES)
                return settle({ output: {} });
            for (let end = received.indexOf("\n"); end !== -1 && !settled; end = received.indexOf("\n")) {
                const line = received.slice(0, end);
                received = received.slice(end + 1);
                let message;
                try {
                    message = JSON.parse(line);
                }
                catch {
                    // Garbled, not forged: no key rotation for a line nobody signed.
                    return settle(proven ? { output: {} } : { failure: "injoignable" });
                }
                if (!proven) {
                    // A readable answer that is not the proof: someone else is there.
                    if (!isProof(message.proof, recallProof(key, nonce)))
                        return settle({ failure: "non authentifié" });
                    proven = true;
                    socket.write(`${JSON.stringify({ prompt })}\n`);
                }
                else {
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
function isProof(received, expected) {
    if (typeof received !== "string" || received.length !== expected.length)
        return false;
    return timingSafeEqual(Buffer.from(received), Buffer.from(expected));
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** True when something accepts connections on `endpoint` within `timeoutMs`. */
export async function isListening(endpoint, timeoutMs) {
    const socket = await connect(endpoint, timeoutMs);
    socket?.destroy();
    return socket !== null;
}
/**
 * Never throws and never outlives `budgetMs` by more than a timer tick. A
 * server that answers with an error, or with something unreadable, yields
 * `{}` without counting as a failure: same fail-silent contract as before.
 */
export async function requestRecall(options) {
    const now = options.now ?? Date.now;
    const deadline = now() + options.budgetMs;
    const retryMs = options.retryMs ?? 100;
    let startedServer = false;
    for (;;) {
        const left = deadline - now();
        if (left <= 0)
            return { output: {}, failure: "injoignable", startedServer };
        const socket = await connect(options.endpoint, left);
        if (socket) {
            const result = await exchange(socket, options.key, options.prompt, deadline - now());
            return "failure" in result ? { output: {}, failure: result.failure, startedServer } : { output: result.output, startedServer };
        }
        if (!startedServer) {
            startedServer = true;
            try {
                options.startServer();
            }
            catch {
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
export function startDetached(serverScript, args, cwd) {
    const child = spawn(process.execPath, [serverScript, ...args], { cwd, detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => { });
    child.unref();
}
/** Why the recall was abandoned, in the words of recall-timeouts.log. */
export function describeFailure(answer, status, coolingDown = false) {
    if (answer.failure === "non authentifié")
        return "serveur non authentifié, clé renouvelée";
    if (answer.failure === "coupé")
        return "connexion coupée par le serveur";
    if (answer.failure === "injoignable" && coolingDown)
        return "serveur en échec récent, pas relancé";
    if (answer.failure === "injoignable")
        return answer.startedServer ? "serveur lancé, pas encore à l'écoute" : "serveur injoignable";
    return status && status.readyAt === null ? "serveur en chauffe" : "réponse trop lente";
}
//# sourceMappingURL=recallClient.js.map