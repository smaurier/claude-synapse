import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmTree } from "./helpers/fsTemp.js";
import { startRecallServer, type RecallHandler, type RunningRecallServer } from "../src/commands/recallServer.js";
import { requestRecall } from "../src/commands/recallClient.js";
import {
  markRecallServerFailure,
  readRecallKey,
  recallEndpoint,
  recallKey,
  recallProof,
  recallServerRecentlyFailed,
  RESTART_COOLDOWN_MS,
} from "../src/commands/recallEndpoint.js";
import { capPrompt, PROMPT_CAP_CHARS } from "../src/commands/recallEngine.js";

// 10/12/2026 : défauts trouvés par la relecture du serveur de rappel, un
// test par défaut. Un processus résident ne doit ni rester figé derrière un
// rappel qui ne finit pas, ni calculer pour personne, ni survivre cassé, ni
// confondre une coupure avec un imposteur.

let dataDir: string;
let endpoint: string;
let key: string;
const running: RunningRecallServer[] = [];
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const ask = (prompt: string, budgetMs = 3000): ReturnType<typeof requestRecall> =>
  requestRecall({ endpoint, key, prompt, budgetMs, startServer: () => {} });

async function serve(handler: RecallHandler, extra: { requestTimeoutMs?: number; maxConsecutiveFailures?: number; onUnhealthy?: () => void } = {}): Promise<void> {
  const server = await startRecallServer({ endpoint, key, handler, ...extra });
  if (server) running.push(server);
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "synapse-recall-robust-"));
  key = recallKey(dataDir);
  endpoint = recallEndpoint(dataDir, "test", key);
});

afterEach(async () => {
  await Promise.all(running.splice(0).map((s) => s.close()));
  rmTree(dataDir);
});

describe("un rappel qui ne finit pas", () => {
  it("ne fige pas le serveur : la requête rend {} à son délai, la suivante est servie", async () => {
    await serve(
      { recall: async (prompt) => (prompt === "bloque" ? new Promise<Record<string, string>>(() => {}) : { additionalContext: prompt }) },
      { requestTimeoutMs: 200 },
    );

    const stuck = await ask("bloque");
    const next = await ask("suivante");

    expect(stuck).toEqual({ output: {}, startedServer: false });
    expect(next.output).toEqual({ additionalContext: "suivante" });
  });

  it("après trop d'échecs d'affilée, le serveur s'arrête pour laisser la place à un neuf", async () => {
    let unhealthy = 0;
    await serve(
      {
        recall: async () => {
          throw new Error("modèle introuvable");
        },
      },
      { maxConsecutiveFailures: 3, onUnhealthy: () => (unhealthy += 1) },
    );

    for (const prompt of ["a", "b", "c"]) await ask(prompt);

    expect(unhealthy).toBe(1);
    expect((await ask("d", 300)).failure).toBe("injoignable");
  });

  it("un succès remet le compte à zéro", async () => {
    let unhealthy = 0;
    await serve(
      {
        recall: async (prompt) => {
          if (prompt === "ok") return {};
          throw new Error("raté");
        },
      },
      { maxConsecutiveFailures: 2, onUnhealthy: () => (unhealthy += 1) },
    );

    for (const prompt of ["raté", "ok", "raté", "ok"]) await ask(prompt);

    expect(unhealthy).toBe(0);
  });
});

describe("une requête abandonnée", () => {
  it("n'est pas calculée quand son client est parti pendant qu'elle attendait", async () => {
    const computed: string[] = [];
    await serve({
      recall: async (prompt) => {
        computed.push(prompt);
        if (prompt === "lente") await sleep(600);
        return {};
      },
    });

    const slow = ask("lente");
    await sleep(50);
    const impatient = await ask("abandonnée", 150);
    await slow;
    await sleep(50);

    expect(impatient.failure).toBe("trop lent");
    expect(computed).toEqual(["lente"]);
  });
});

describe("ce qui n'est pas un imposteur", () => {
  async function fakeServer(onNonce: (socket: Socket, nonce: string) => void): Promise<() => Promise<void>> {
    const server = createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", (chunk: Buffer) => onNonce(socket, (JSON.parse(chunk.toString("utf8").split("\n")[0] ?? "{}") as { nonce: string }).nonce));
    });
    await new Promise<void>((resolve) => server.listen(endpoint, resolve));
    return () => new Promise<void>((resolve) => server.close(() => resolve()));
  }

  it("une ligne illisible avant la preuve : pas joignable, mais pas de quoi renouveler la clé", async () => {
    const close = await fakeServer((socket) => socket.write("ceci n'est pas du JSON\n"));
    try {
      expect((await ask("bonjour")).failure).toBe("injoignable");
    } finally {
      await close();
    }
  });

  it("une coupure après la preuve est notée, pas confondue avec une réponse vide", async () => {
    const close = await fakeServer((socket, nonce) => {
      socket.write(`${JSON.stringify({ proof: recallProof(key, nonce) })}\n`);
      socket.once("data", () => socket.destroy());
    });
    try {
      expect((await ask("bonjour")).failure).toBe("coupé");
    } finally {
      await close();
    }
  });
});

describe("la clé du canal", () => {
  it("n'existe qu'une fois créée, et deux créations s'accordent sur la même", () => {
    const fresh = mkdtempSync(join(tmpdir(), "synapse-recall-key-"));
    try {
      expect(readRecallKey(fresh)).toBeNull();
      const first = recallKey(fresh);
      expect(recallKey(fresh)).toBe(first);
      expect(readRecallKey(fresh)).toBe(first);
      expect(readFileSync(join(fresh, "recall-server.key"), "utf8")).toMatch(/^[0-9a-f]{32}$/);
    } finally {
      rmTree(fresh);
    }
  });

  it("la preuve est étiquetée : ce n'est pas un simple HMAC du nonce", () => {
    expect(recallProof(key, "abc")).toMatch(/^[0-9a-f]{64}$/);
    expect(recallProof(key, "abc")).not.toBe(recallProof(key, "abd"));
  });
});

describe("après un serveur en échec", () => {
  it("aucun nouveau départ pendant le délai de grâce, puis de nouveau", () => {
    expect(recallServerRecentlyFailed(dataDir)).toBe(false);

    markRecallServerFailure(dataDir, new Date());

    expect(recallServerRecentlyFailed(dataDir)).toBe(true);
    expect(recallServerRecentlyFailed(dataDir, Date.now() + RESTART_COOLDOWN_MS + 1)).toBe(false);
  });
});

describe("capPrompt", () => {
  it("laisse un prompt ordinaire intact", () => {
    expect(capPrompt("une question ordinaire")).toBe("une question ordinaire");
  });

  it("garde le début et la fin d'un texte collé démesuré", () => {
    const huge = `${"d".repeat(PROMPT_CAP_CHARS)}${"m".repeat(100_000)}${"f".repeat(PROMPT_CAP_CHARS)}`;

    const capped = capPrompt(huge);

    expect(capped.length).toBe(2 * PROMPT_CAP_CHARS + 1);
    expect(capped.startsWith("d")).toBe(true);
    expect(capped.endsWith("f")).toBe(true);
    expect(capped).not.toContain("m");
  });
});
