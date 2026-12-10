import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmTree } from "./helpers/fsTemp.js";
import { recordRecallTimeout, RECALL_DEADLINE_MS, recallTimeoutLogPath, remainingBudgetMs } from "../src/commands/recallDeadline.js";

// 15/11/2026 : 159 annulations du hook UserPromptSubmit relevées dans les
// transcripts du poste pro (15,4 à 24,6 s, plafond 15 s). C'est le harnais
// qui coupait, en rouge ; désormais c'est le rappel qui s'arrête lui-même.
// 10/12/2026 : le travail vit dans un serveur résident, le hook ne fait que
// lui parler (recall-server.test.ts) ; ici, l'échéance et sa trace.

let dir: string | undefined;
afterEach(() => {
  if (dir) rmTree(dir);
  dir = undefined;
});

describe("remainingBudgetMs", () => {
  it("compte depuis le démarrage du processus du hook, pas depuis l'armement du minuteur", () => {
    expect(remainingBudgetMs(8000, 250)).toBe(7750);
  });

  it("vaut zéro, jamais moins, quand node a mis plus longtemps à démarrer que l'échéance", () => {
    expect(remainingBudgetMs(8000, 9500)).toBe(0);
  });
});

describe("recordRecallTimeout", () => {
  it("laisse une trace datée : un repli silencieux sans trace est une panne qu'on ne mesure plus", () => {
    dir = mkdtempSync(join(tmpdir(), "synapse-deadline-"));
    recordRecallTimeout(dir, 8000, undefined, new Date("2026-11-15T20:00:00Z"));
    recordRecallTimeout(dir, 8000, undefined, new Date("2026-11-15T20:05:00Z"));
    const log = readFileSync(recallTimeoutLogPath(dir), "utf8").trim().split("\n");
    expect(log).toEqual([
      "2026-11-15T20:00:00.000Z rappel abandonné après 8000 ms",
      "2026-11-15T20:05:00.000Z rappel abandonné après 8000 ms",
    ]);
  });

  it("dit la cause et la session, après le début de ligne que lisent les relevés existants", () => {
    dir = mkdtempSync(join(tmpdir(), "synapse-deadline-"));
    recordRecallTimeout(dir, 8012, { reason: "serveur en chauffe", sessionId: "abc" }, new Date("2026-12-10T08:00:00Z"));
    recordRecallTimeout(dir, 8003, { reason: "serveur injoignable", sessionId: undefined }, new Date("2026-12-10T08:01:00Z"));
    const log = readFileSync(recallTimeoutLogPath(dir), "utf8").trim().split("\n");
    expect(log).toEqual([
      "2026-12-10T08:00:00.000Z rappel abandonné après 8012 ms (serveur en chauffe, session abc)",
      "2026-12-10T08:01:00.000Z rappel abandonné après 8003 ms (serveur injoignable)",
    ]);
  });

  it("ne lève jamais, même si le dossier n'existe pas", () => {
    const absent = join(tmpdir(), "synapse-dossier-qui-n-existe-pas", "x");
    expect(() => recordRecallTimeout(absent, 8000)).not.toThrow();
    expect(existsSync(recallTimeoutLogPath(absent))).toBe(false);
  });
});

describe("échéance interne vs plafond du harnais", () => {
  it("laisse au moins 5 s de marge sous le timeout du hook (sortie de node, écriture de la trace)", () => {
    const hooks = JSON.parse(readFileSync(join(__dirname, "..", "hooks", "hooks.json"), "utf8")) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string; timeout?: number }> }>>;
    };
    const recall = hooks.hooks.UserPromptSubmit?.flatMap((g) => g.hooks).find((h) => h.command.includes("proactiveRecallCli.js"));
    expect(recall?.timeout).toBeDefined();
    expect(RECALL_DEADLINE_MS + 5000).toBeLessThanOrEqual((recall?.timeout ?? 0) * 1000);
  });
});

// Every module the hook loads is time taken from the recall's budget. The
// 0.1.17 hook already kept the work out of its process; this keeps the
// model, SQLite and the corpus out of its imports, transitively.
describe("contrat : le hook n'importe rien de lourd", () => {
  const commandsDir = join(__dirname, "..", "src", "commands");
  const importsOf = (file: string): string[] =>
    [...readFileSync(join(commandsDir, file), "utf8").matchAll(/^import [^;]*? from "([^"]+)";/gm)].map((m) => m[1] ?? "");

  function closure(entry: string): Set<string> {
    const seen = new Set<string>();
    const visit = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const spec of importsOf(file)) if (spec.startsWith("./")) visit(spec.slice(2).replace(/\.js$/, ".ts"));
    };
    visit(entry);
    return seen;
  }

  it.each(["proactiveRecallCli.ts", "recallWarmCli.ts"])("%s ne charge ni le modèle, ni l'index, ni le moteur", (entry) => {
    const files = closure(entry);
    const specs = [...files].flatMap(importsOf);

    expect([...files].sort()).not.toContain("recallEngine.ts");
    expect([...files].sort()).not.toContain("proactiveRecall.ts");
    expect(specs.filter((s) => s.includes("/rag/") || s.includes("transformers") || s.includes("sqlite"))).toEqual([]);
  });

  it("le contrat sait rougir : le moteur, lui, charge l'index et le modèle", () => {
    const specs = [...closure("recallEngine.ts")].flatMap(importsOf);

    expect(specs.some((s) => s.includes("/rag/"))).toBe(true);
  });

  // Listening first makes the channel the lock: a second server started at
  // the same moment must find it taken before paying seconds of imports.
  it("le serveur ne charge le moteur qu'après avoir pris le canal", () => {
    const source = readFileSync(join(commandsDir, "recallServerCli.ts"), "utf8");

    expect([...closure("recallServerCli.ts")]).not.toContain("recallEngine.ts");
    expect(source).toContain('import("./recallEngine.js")');
    expect(source.indexOf("await startRecallServer(")).toBeLessThan(source.indexOf("await loadEngine()"));
  });
});
