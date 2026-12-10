import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmTree } from "./helpers/fsTemp.js";
import { writeLocalConfig } from "../src/config/config.js";
import { loadCorpus } from "../src/rag/corpus.js";
import { rebuildIfStale } from "../src/rag/search.js";
import { VectorStore } from "../src/rag/store.js";
import { RecallEngine } from "../src/commands/recallEngine.js";

// 10/12/2026 : le moteur du serveur de rappel garde le modèle, l'index et la
// mémoire entre deux prompts. Ce qu'il doit garantir : ne relire que ce qui
// a changé, ne jamais reconstruire l'index (backlog 51), et rendre le même
// rappel que l'ancien chemin. Modèle factice ici ; le vrai a son test
// d'intégration (recall-engine.integration.test.ts).

const KEYWORDS = ["chat", "voiture", "épargne"];
/** A toy embedding: one dimension per keyword, plus a constant. */
const toyEmbed = (text: string): number[] => [...KEYWORDS.map((k) => text.toLowerCase().split(k).length - 1), 0.1];

let root: string;
let pluginDataDir: string;
let hub: string;
let embedCalls: number;

const indexPath = (): string => join(hub, ".synapse", "index.sqlite");

function engine(identity: string | null = "toy@1"): RecallEngine {
  return new RecallEngine(pluginDataDir, {
    embedderIdentity: identity,
    embedQuery: async (text) => {
      embedCalls += 1;
      return toyEmbed(text);
    },
  });
}

async function buildIndex(): Promise<void> {
  mkdirSync(join(hub, ".synapse"), { recursive: true });
  const store = new VectorStore(indexPath());
  try {
    await rebuildIfStale(store, loadCorpus(hub), toyEmbed, "toy@1");
  } finally {
    store.close();
  }
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "synapse-recall-engine-"));
  pluginDataDir = join(root, "data");
  hub = join(root, "hub");
  mkdirSync(pluginDataDir, { recursive: true });
  mkdirSync(hub, { recursive: true });
  writeLocalConfig(join(pluginDataDir, "local-config.json"), {
    hubUrl: "git@github.com:example-user/my-hub.git",
    hubClonePath: hub,
    machineId: "test-machine",
  });
  writeFileSync(join(hub, "chat.md"), "Le chat dort sur le canapé, le chat ronronne.", "utf8");
  writeFileSync(join(hub, "voiture.md"), "La voiture roule. ⛔ Jamais la voiture sans contrôle technique.", "utf8");
  embedCalls = 0;
  await buildIndex();
});

afterEach(() => {
  rmTree(root);
});

describe("RecallEngine", () => {
  it("rappelle la mémoire pertinente, avertissement compris", async () => {
    const output = await engine().recall("où est-ce que la voiture doit passer");

    expect(output.additionalContext).toContain("## Synapse — relevant memories\n\n- voiture.md");
    expect(output.additionalContext).toContain("contrainte potentielle");
  });

  it("ne rouvre pas les fichiers inchangés d'un prompt à l'autre, rouvre celui qui change", async () => {
    const recall = engine();
    await recall.recall("parle-moi du chat de la maison");
    await recall.recall("parle-moi encore du chat de la maison");
    expect(recall.corpusFilesRead).toBe(2);

    writeFileSync(join(hub, "chat.md"), "Le chat a déménagé chez la voisine.", "utf8");
    await recall.recall("parle-moi encore du chat de la maison");

    expect(recall.corpusFilesRead).toBe(3);
  });

  it("ne recharge l'index que quand le fichier change sur le disque", async () => {
    const recall = engine();
    await recall.recall("parle-moi du chat de la maison");
    await recall.recall("parle-moi encore du chat de la maison");
    expect(recall.indexLoads).toBe(1);

    const store = new VectorStore(indexPath());
    store.upsert("nouveau.md", [0, 0, 1, 0.1]);
    store.close();
    await recall.recall("parle-moi encore du chat de la maison");

    expect(recall.indexLoads).toBe(2);
  });

  it("ne reconstruit jamais l'index : seule la question passe par le modèle, même sur un index périmé", async () => {
    writeFileSync(join(hub, "epargne.md"), "Mon épargne de précaution, épargne intouchable.", "utf8");

    const output = await engine().recall("que sais-tu de mon épargne de précaution");

    expect(embedCalls).toBe(1);
    expect(output.additionalContext ?? "").not.toContain("epargne.md (0.");
  });

  it("un index d'un autre embedder ne sert plus, les correspondances exactes restent", async () => {
    const recall = engine("autre-modèle@2");

    const literal = await recall.recall("Le chat dort sur le canapé");
    const semantic = await recall.recall("parle-moi du chat de la maison");

    expect(literal.additionalContext).toContain("- chat.md (exact)");
    expect(semantic).toEqual({});
  });

  it("une identité invérifiable (null) ne bloque pas la recherche, même abstention que searchIndex", async () => {
    const output = await engine(null).recall("parle-moi du chat de la maison");

    expect(output.additionalContext).toContain("- chat.md");
  });

  it("un prompt court ne coûte rien", async () => {
    const recall = engine();

    expect(await recall.recall("le chat ?")).toEqual({});
    expect(embedCalls).toBe(0);
    expect(recall.corpusFilesRead).toBe(0);
  });

  it("un index illisible ne fait pas échouer le rappel : les correspondances exactes restent, et c'est noté", async () => {
    rmTree(join(hub, ".synapse"));
    mkdirSync(join(hub, ".synapse"), { recursive: true });
    writeFileSync(indexPath(), "ceci n'est pas une base SQLite, mais un fichier abîmé", "utf8");
    const logged: string[] = [];
    const recall = new RecallEngine(pluginDataDir, {
      embedderIdentity: "toy@1",
      embedQuery: async (text) => toyEmbed(text),
      log: (message) => logged.push(message),
    });

    const output = await recall.recall("Le chat dort sur le canapé");

    expect(output.additionalContext).toContain("- chat.md (exact)");
    expect(logged.join("\n")).toMatch(/index illisible pour l'instant, rappel exact seulement/);
  });

  it("sans index, répond sans planter et sans créer de fichier", async () => {
    rmTree(join(hub, ".synapse"));

    const output = await engine().recall("Le chat dort sur le canapé");

    expect(output.additionalContext).toContain("- chat.md (exact)");
    expect(existsSync(indexPath())).toBe(false);
  });
});
