import { it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmTree } from "./helpers/fsTemp.js";
import { describeWithModel } from "./helpers/model.js";
import { writeLocalConfig } from "../src/config/config.js";
import { loadCorpus } from "../src/rag/corpus.js";
import { chunkFileForEmbedding, embedLocal, embedQuery, getEmbedderIdentity } from "../src/rag/embeddingProvider.js";
import { rebuildIfStale } from "../src/rag/search.js";
import { cosineSimilarity, VectorStore } from "../src/rag/store.js";
import { RecallEngine } from "../src/commands/recallEngine.js";

// 10/12/2026 : le moteur du serveur de rappel avec le vrai modèle, le vrai
// index (vecteurs en Float32) et le vrai découpage des prompts longs.
// embedQuery est passé tel quel plutôt que par défaut : le chemin par défaut
// redirige le cache du modèle vers le dossier de données du test, ce qui
// retéléchargerait 120 Mo (voir tests/globalSetup.ts).

let root: string;
let pluginDataDir: string;
let hub: string;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "synapse-recall-engine-it-"));
  pluginDataDir = join(root, "data");
  hub = join(root, "hub");
  mkdirSync(pluginDataDir, { recursive: true });
  mkdirSync(join(hub, ".synapse"), { recursive: true });
  writeLocalConfig(join(pluginDataDir, "local-config.json"), {
    hubUrl: "git@github.com:example-user/my-hub.git",
    hubClonePath: hub,
    machineId: "test-machine",
  });
  writeFileSync(join(hub, "epargne.md"), "Épargne de précaution : le livret reste intouchable, jamais d'avance sur salaire.", "utf8");
  writeFileSync(join(hub, "cuisine.md"), "Recette : faire bouillir les pâtes dix minutes dans l'eau salée.", "utf8");
  writeFileSync(join(hub, "jardin.md"), "Tailler les rosiers en mars, arroser les tomates le soir.", "utf8");
  const store = new VectorStore(join(hub, ".synapse", "index.sqlite"));
  try {
    await rebuildIfStale(store, loadCorpus(hub), embedLocal, getEmbedderIdentity(), chunkFileForEmbedding);
  } finally {
    store.close();
  }
});

afterEach(() => {
  rmTree(root);
});

describeWithModel("RecallEngine avec le vrai modèle", () => {
  it("rappelle la bonne mémoire pour une question ordinaire", async () => {
    const engine = new RecallEngine(pluginDataDir, { embedQuery });

    const output = await engine.recall("combien de temps faut-il cuire les pâtes ce soir");

    expect(output.additionalContext).toMatch(/relevant memories\n\n- cuisine\.md/);
  }, 120_000);

  // Measured while writing this test: the same long prompt scored 0.24
  // against jardin.md when sent whole (below MIN_SCORE 0.45, so no recall at
  // all), 0.51 once cut into windows.
  const longPrompt =
    "Bonjour, voici mes notes de la semaine. " +
    "Réunion lundi avec l'équipe sur le budget du trimestre et les recrutements. ".repeat(6) +
    "Question : que faire au jardin ce week-end, tailler les rosiers ou planter les tomates ?";

  it("rappelle encore la bonne mémoire quand le prompt est un long texte collé", async () => {
    const engine = new RecallEngine(pluginDataDir, { embedQuery });

    const output = await engine.recall(longPrompt);

    expect(output.additionalContext).toMatch(/relevant memories\n\n- jardin\.md/);
  }, 120_000);

  it("le découpage rapproche le prompt long de sa mémoire, là où le prompt entier la ratait", async () => {
    const memory = await embedLocal("Tailler les rosiers en mars, arroser les tomates le soir.");

    const whole = cosineSimilarity(await embedLocal(longPrompt), memory);
    const windowed = cosineSimilarity(await embedQuery(longPrompt), memory);

    expect(windowed).toBeGreaterThan(whole + 0.1);
  }, 120_000);
});
