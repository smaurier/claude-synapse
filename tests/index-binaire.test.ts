import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeEmbedding, encodeEmbedding, searchMatrix, VectorStore } from "../src/rag/store.js";
import { CorpusCache, corpusStatManifest, loadCorpus, statCorpus } from "../src/rag/corpus.js";
import { writeLocalConfig } from "../src/config/config.js";
import { rmTree } from "./helpers/fsTemp.js";

// 10/12/2026 : sur le poste pro, chaque rappel relisait 74 Mo de vecteurs en
// texte JSON (1,3 à 3 s), et chaque rafraîchissement relisait les 362 fichiers
// de la mémoire (0,8 s au calme, jusqu'à 11,5 s sous charge, l'antivirus
// scannant chaque fichier ouvert) pour conclure presque toujours « rien à faire ».

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "synapse-index-binaire-"));
});

afterEach(() => {
  rmTree(root);
});

describe("vecteurs en Float32", () => {
  it("un vecteur encodé se relit à l'identique, à la précision Float32 près", () => {
    const vector = [0.25, -1, 3.5, 0.1];

    const decoded = decodeEmbedding(encodeEmbedding(vector));

    expect(Array.from(decoded)).toEqual(Array.from(Float32Array.from(vector)));
    expect(encodeEmbedding(vector).byteLength).toBe(16);
  });

  it("relit aussi un vecteur écrit en JSON par la 0.1.17", () => {
    expect(Array.from(decodeEmbedding("[1,0,0.5]"))).toEqual([1, 0, 0.5]);
  });

  it("refuse en clair ce qu'il ne sait pas lire", () => {
    expect(() => decodeEmbedding(42)).toThrow(/illisible/);
  });

  it("l'index écrit des blobs, pas du texte", () => {
    const dbPath = join(root, "index.sqlite");
    const store = new VectorStore(dbPath);
    store.upsert("a.md", [1, 0, 0]);
    store.close();

    const db = new DatabaseSync(dbPath);
    const row = db.prepare("SELECT typeof(embedding) AS kind FROM vectors").get() as { kind: string };
    db.close();
    expect(row.kind).toBe("blob");
  });
});

describe("index écrit par la 0.1.17 (vecteurs en texte JSON)", () => {
  let dbPath: string;

  function legacyIndex(): void {
    new VectorStore(dbPath).close(); // crée le schéma
    const db = new DatabaseSync(dbPath);
    db.prepare("INSERT INTO vectors (path, embedding) VALUES (?, ?)").run("a.md", "[1,0,0]");
    db.prepare("INSERT INTO vectors (path, embedding) VALUES (?, ?)").run("b.md", "[0,1,0]");
    db.prepare("INSERT INTO pending_chunks (chunk_id, source_path, file_hash, embedding) VALUES (?, ?, ?, ?)").run("c.md#0", "c.md", "h", "[0,0,1]");
    db.close();
  }

  beforeEach(() => {
    dbPath = join(root, "index.sqlite");
    legacyIndex();
  });

  it("se cherche tel quel, mélangé à des blobs, avant toute migration", () => {
    const store = new VectorStore(dbPath);
    store.upsert("d.md", [0.9, 0.1, 0]);

    const results = store.search([1, 0, 0], 3);
    store.close();

    expect(results.map((r) => r.path)).toEqual(["a.md", "d.md", "b.md"]);
  });

  it("migre tout en une fois, puis plus rien", () => {
    const store = new VectorStore(dbPath);

    expect(store.migrateTextEmbeddings()).toBe(3);
    expect(store.migrateTextEmbeddings()).toBe(0);
    expect(store.search([0, 1, 0], 1)[0]?.path).toBe("b.md");
    expect(store.resumePendingChunks("c.md", "h").get("c.md#0")).toEqual([0, 0, 1]);
    store.close();

    const db = new DatabaseSync(dbPath);
    const left = db.prepare("SELECT COUNT(*) AS n FROM vectors WHERE typeof(embedding) = 'text'").get() as { n: number };
    db.close();
    expect(left.n).toBe(0);
  });
});

describe("searchMatrix", () => {
  it("classe comme VectorStore.search, sans SQLite", () => {
    const store = new VectorStore(join(root, "index.sqlite"));
    store.upsert("a.md", [1, 0, 0]);
    store.upsert("b.md", [0, 1, 0]);
    store.upsert("c.md", [0.9, 0.1, 0]);

    const fromMatrix = searchMatrix(store.loadVectorMatrix(), [1, 0, 0], 3);
    const fromStore = store.search([1, 0, 0], 3);
    store.close();

    expect(fromMatrix.map((r) => r.path)).toEqual(["a.md", "c.md", "b.md"]);
    expect(fromMatrix).toEqual(fromStore);
  });

  it("ne répond rien à une requête nulle plutôt que de diviser par zéro", () => {
    const store = new VectorStore(join(root, "index.sqlite"));
    store.upsert("a.md", [1, 0, 0]);
    const matrix = store.loadVectorMatrix();
    store.close();

    expect(searchMatrix(matrix, [0, 0, 0], 3)).toEqual([]);
  });
});

describe("statCorpus et son empreinte", () => {
  beforeEach(() => {
    mkdirSync(join(root, "sous"), { recursive: true });
    writeFileSync(join(root, "a.md"), "aaa", "utf8");
    writeFileSync(join(root, "sous", "b.md"), "bb", "utf8");
    writeFileSync(join(root, "note.txt"), "ignoré", "utf8");
  });

  it("liste les mêmes fichiers que loadCorpus, dans le même ordre, avec leur taille", () => {
    const entries = statCorpus(root);

    expect(entries.map((e) => e.path)).toEqual(loadCorpus(root).map((f) => f.path));
    expect(entries.map((e) => e.size)).toEqual([3, 2]);
  });

  it("l'empreinte change quand un fichier est réécrit, ajouté ou supprimé", () => {
    const before = corpusStatManifest(root, statCorpus(root));
    const later = new Date(Date.now() + 5000);

    utimesSync(join(root, "a.md"), later, later);
    const touched = corpusStatManifest(root, statCorpus(root));
    writeFileSync(join(root, "c.md"), "c", "utf8");
    const added = corpusStatManifest(root, statCorpus(root));
    rmSync(join(root, "c.md"));
    const removed = corpusStatManifest(root, statCorpus(root));

    expect(touched).not.toBe(before);
    expect(added).not.toBe(touched);
    expect(removed).toBe(touched);
  });
});

describe("CorpusCache", () => {
  it("ne rouvre que les fichiers modifiés, et oublie les fichiers supprimés", () => {
    writeFileSync(join(root, "a.md"), "aaa", "utf8");
    writeFileSync(join(root, "b.md"), "bbb", "utf8");
    const cache = new CorpusCache();

    expect(cache.load(root)).toEqual(loadCorpus(root));
    expect(cache.filesRead).toBe(2);

    cache.load(root);
    expect(cache.filesRead).toBe(2);

    writeFileSync(join(root, "b.md"), "b modifié", "utf8");
    rmSync(join(root, "a.md"));
    expect(cache.load(root)).toEqual([{ path: "b.md", content: "b modifié" }]);
    expect(cache.filesRead).toBe(3);
  });
});

// Two or three full refreshes per test, each re-importing the refresh
// modules: over the 5 s default when the whole suite runs on a loaded machine.
describe("rafraîchissement sur un corpus inchangé", { timeout: 30_000 }, () => {
  let pluginDataDir: string;
  let hubDir: string;

  function fakeTransformers(): Record<string, unknown> {
    return {
      env: {},
      AutoTokenizer: {
        from_pretrained: async () => ({
          encode: (text: string) => Array.from(text, (ch) => ch.charCodeAt(0)).slice(0, 100),
          decode: (ids: number[]) => String.fromCharCode(...ids),
        }),
      },
      pipeline: async () => async (text: string) => ({ data: Float32Array.from([text.length, 1, 0]) }),
    };
  }

  async function refresh(): Promise<Awaited<ReturnType<typeof import("../src/commands/refreshIndex.js").runRefreshIndex>>> {
    vi.resetModules();
    vi.doMock("@huggingface/transformers", fakeTransformers);
    const { runRefreshIndex } = await import("../src/commands/refreshIndex.js");
    return runRefreshIndex(pluginDataDir, undefined, join(root, "plugin-root-sans-package-json"));
  }

  // A whole second: NTFS keeps modification times to 100 ns, a Date only to
  // the millisecond, so restoring an arbitrary mtime would not be exact.
  const roundTime = new Date("2026-12-01T08:00:00Z");

  /** Same size, same modification time, different content: only a refresh
   *  that never opens the file can miss the change. */
  function rewriteBehindTheStatsBack(path: string, content: string): void {
    expect(Buffer.byteLength(content)).toBe(statSync(path).size);
    writeFileSync(path, content, "utf8");
    utimesSync(path, roundTime, roundTime);
  }

  beforeEach(() => {
    pluginDataDir = join(root, "plugin-data");
    hubDir = join(root, "hub");
    mkdirSync(pluginDataDir, { recursive: true });
    mkdirSync(hubDir, { recursive: true });
    writeLocalConfig(join(pluginDataDir, "local-config.json"), {
      hubUrl: "git@github.com:example-user/my-hub.git",
      hubClonePath: hubDir,
      machineId: "test-machine",
    });
    writeFileSync(join(hubDir, "chat.md"), "Le chat dort.", "utf8");
    utimesSync(join(hubDir, "chat.md"), roundTime, roundTime);
  });

  afterEach(() => {
    vi.doUnmock("@huggingface/transformers");
  });

  it("ne rouvre aucun fichier quand tailles et dates n'ont pas bougé", async () => {
    await refresh();
    rewriteBehindTheStatsBack(join(hubDir, "chat.md"), "Le chat mord.");

    const result = await refresh();

    expect(result).toMatchObject({ indexCompleted: true, filesEmbedded: 0 });
  });

  it("relit dès qu'une date change (le chemin rapide sait rougir)", async () => {
    await refresh();
    rewriteBehindTheStatsBack(join(hubDir, "chat.md"), "Le chat mord.");
    const later = new Date(Date.now() + 5000);
    utimesSync(join(hubDir, "chat.md"), later, later);

    const result = await refresh();

    expect(result).toMatchObject({ indexCompleted: true, filesEmbedded: 1 });
  });

  it("convertit au premier passage un index de la 0.1.17, une seule fois", async () => {
    await refresh();
    const db = new DatabaseSync(join(hubDir, ".synapse", "index.sqlite"));
    db.prepare("UPDATE vectors SET embedding = ?").run("[13,1,0]");
    db.close();

    const first = await refresh();
    const second = await refresh();

    expect(first.vectorsMigrated).toBe(1);
    expect(second.vectorsMigrated).toBeUndefined();
  });
});
