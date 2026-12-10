import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VectorStore } from "../src/rag/store.js";
import { rmTree } from "./helpers/fsTemp.js";

// Same workaround as src/rag/store.ts: a static import of node:sqlite trips Vite.
const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

let root: string;
let dbPath: string;
let store: VectorStore;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "synapse-rag-"));
  dbPath = join(root, "index.sqlite");
  store = new VectorStore(dbPath);
});

afterEach(() => {
  store.close();
  rmTree(root);
});

describe("VectorStore", () => {
  it("returns no results when empty", () => {
    expect(store.search([1, 0, 0], 5)).toEqual([]);
  });

  it("ranks results by cosine similarity, closest first", () => {
    store.upsert("a.md", [1, 0, 0]);
    store.upsert("b.md", [0, 1, 0]);
    store.upsert("c.md", [0.9, 0.1, 0]); // close to a.md

    const results = store.search([1, 0, 0], 3);

    expect(results.map((r) => r.path)).toEqual(["a.md", "c.md", "b.md"]);
  });

  it("respects topK", () => {
    store.upsert("a.md", [1, 0, 0]);
    store.upsert("b.md", [0, 1, 0]);
    store.upsert("c.md", [0, 0, 1]);
    expect(store.search([1, 0, 0], 1)).toHaveLength(1);
  });

  it("upsert replaces an existing entry for the same path rather than duplicating it", () => {
    store.upsert("a.md", [1, 0, 0]);
    store.upsert("a.md", [0, 1, 0]); // same path, new embedding
    const results = store.search([0, 1, 0], 10);
    expect(results).toHaveLength(1);
    expect(results[0]?.path).toBe("a.md");
  });

  it("clear empties the store", () => {
    store.upsert("a.md", [1, 0, 0]);
    store.clear();
    expect(store.search([1, 0, 0], 5)).toEqual([]);
  });

  // Ajoute 14/08 (revue de code) : clear() oubliait de reinitialiser le
  // fingerprint, ce qui aurait fait sauter silencieusement une reconstruction
  // d'index sur un corpus inchange apres un clear().
  it("clear() also resets the fingerprint back to null", () => {
    store.setFingerprint("abc123");
    store.clear();
    expect(store.getFingerprint()).toBeNull();
  });

  it("persists a fingerprint alongside the vectors, defaulting to null", () => {
    expect(store.getFingerprint()).toBeNull();
    store.setFingerprint("abc123");
    expect(store.getFingerprint()).toBe("abc123");
  });

  // backlog #50 (16/10/2026): same meta key/value table as fingerprint, so
  // no schema migration — a store an older plugin version already created
  // simply has no "embedderIdentity" row, hence the null default below,
  // which rebuildIfStale (search.ts) treats as "unknown producer, rebuild".
  it("persists an embedder identity alongside the vectors, defaulting to null", () => {
    expect(store.getEmbedderIdentity()).toBeNull();
    store.setEmbedderIdentity("model@4.3.1");
    expect(store.getEmbedderIdentity()).toBe("model@4.3.1");
  });

  it("clear() also resets the embedder identity back to null", () => {
    store.setEmbedderIdentity("model@4.3.1");
    store.clear();
    expect(store.getEmbedderIdentity()).toBeNull();
  });

  it("survives being reopened from the same file (data actually persists to disk)", () => {
    store.upsert("a.md", [1, 0, 0]);
    store.setFingerprint("xyz");
    store.close();

    const reopened = new VectorStore(dbPath);
    expect(reopened.getFingerprint()).toBe("xyz");
    expect(reopened.search([1, 0, 0], 1)).toHaveLength(1);
    reopened.close();
  });
});

describe("VectorStore — incremental rebuild support", () => {
  it("deleteChunksForSourcePath removes the bare-path row and every #N chunk of that file", () => {
    store.upsert("big.md", [1, 0, 0]);
    store.upsert("big.md#0", [1, 0, 0]);
    store.upsert("big.md#1", [1, 0, 0]);
    store.upsert("other.md", [0, 1, 0]); // must survive — different source file

    store.deleteChunksForSourcePath("big.md");

    const results = store.search([1, 0, 0], 10);
    expect(results.map((r) => r.path)).toEqual(["other.md"]);
  });

  it("tracks and retrieves per-file content hashes", () => {
    expect(store.getFileHashes()).toEqual({});
    store.setFileHash("a.md", "hash-a");
    store.setFileHash("b.md", "hash-b");
    expect(store.getFileHashes()).toEqual({ "a.md": "hash-a", "b.md": "hash-b" });
  });

  it("setFileHash overwrites an existing hash for the same path", () => {
    store.setFileHash("a.md", "old");
    store.setFileHash("a.md", "new");
    expect(store.getFileHashes()).toEqual({ "a.md": "new" });
  });

  it("deleteFileHash removes only the given path's hash", () => {
    store.setFileHash("a.md", "hash-a");
    store.setFileHash("b.md", "hash-b");
    store.deleteFileHash("a.md");
    expect(store.getFileHashes()).toEqual({ "b.md": "hash-b" });
  });

  it("clear() also wipes file hashes, not just vectors", () => {
    store.setFileHash("a.md", "hash-a");
    store.clear();
    expect(store.getFileHashes()).toEqual({});
  });
});

// Backlog 51 (16/10/2026) : depuis que la reconstruction tourne dans un hook
// Stop asynchrone, deux processus peuvent toucher index.sqlite en même temps
// (le Stop qui ré-embedde, le UserPromptSubmit qui lit). Sans busy_timeout,
// SQLite lève « database is locked » immédiatement au premier chevauchement
// — le rappel dégraderait en `{}` pour rien. Attendre un peu suffit : les
// verrous d'écriture sont courts (un upsert à la fois).
describe("VectorStore — verrou SQLite concurrent", () => {
  it("attend busyTimeoutMs avant d'abandonner quand un autre processus tient le verrou d'écriture", async () => {
    // Même contournement que store.ts : l'import statique de node:sqlite fait trébucher Vite.
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
    const other = new DatabaseSync(dbPath);
    other.exec("BEGIN IMMEDIATE"); // verrou RESERVED : bloque les écrivains, pas les lecteurs
    const patient = new VectorStore(dbPath, { busyTimeoutMs: 200 });
    try {
      const start = Date.now();
      expect(() => patient.upsert("a.md", [1, 0, 0])).toThrow(/locked|busy/i);
      expect(Date.now() - start).toBeGreaterThanOrEqual(150);
    } finally {
      patient.close();
      other.exec("ROLLBACK");
      other.close();
    }
  });

  // DEFAULT_BUSY_TIMEOUT_MS (store.ts) vaut 5000ms — exactement le délai par
  // défaut du test runner, sans aucune marge. Jamais une vraie régression :
  // ce test attendait pile sur le fil depuis toujours, et une machine chargée
  // (contention CPU réelle, pas le code sous test) suffit à le faire basculer.
  // Un vrai dépassement de busy_timeout serait un bug ; un dépassement de
  // SEULEMENT le timeout du test, sans toucher au comportement, n'en est pas un.
  it("sans option, attend aussi : le défaut n'est pas zéro, sinon le hook de rappel échouerait au premier chevauchement", async () => {
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
    const other = new DatabaseSync(dbPath);
    other.exec("BEGIN IMMEDIATE");
    const patient = new VectorStore(dbPath);
    try {
      const start = Date.now();
      expect(() => patient.upsert("a.md", [1, 0, 0])).toThrow(/locked|busy/i);
      expect(Date.now() - start).toBeGreaterThanOrEqual(150);
    } finally {
      patient.close();
      other.exec("ROLLBACK");
      other.close();
    }
  }, 10_000);
});

// 18/11/2026 : l'index du poste pro faisait 278,6 Mo, dont 204 Mo de pages
// libres (73 %), laissées par les refresh qui réécrivaient en boucle les
// chunks d'une fiche de 693 Ko. SQLite réutilise ces pages mais ne rend jamais
// la place : seul un VACUUM la rend.
describe("VectorStore.compactIfMostlyFree", () => {
  const bigEmbedding = Array.from({ length: 20_000 }, (_, i) => i / 20_000); // 80 Ko per row as Float32
  const fillThenEmpty = (rows: number): void => {
    for (let i = 0; i < rows; i++) store.upsert(`junk-${i}`, bigEmbedding);
    store.clear();
  };

  it("rend la place quand plus de la moitié de l'index est libre", () => {
    fillThenEmpty(20);

    const compaction = store.compactIfMostlyFree({ minFreeBytes: 1024 * 1024 });

    expect(compaction).not.toBeNull();
    expect(compaction!.afterBytes).toBeLessThan(compaction!.beforeBytes / 4);
  });

  it("ne touche à rien quand moins de la moitié est libre", () => {
    for (let i = 0; i < 20; i++) store.upsert(`garde#${i}`, bigEmbedding);
    for (let i = 0; i < 5; i++) store.upsert(`jette#${i}`, bigEmbedding);
    store.deleteChunksForSourcePath("jette");

    expect(store.compactIfMostlyFree({ minFreeBytes: 0 })).toBeNull();
  });

  it("ne touche à rien sous le plancher, même vide à plus de moitié", () => {
    fillThenEmpty(20);

    expect(store.compactIfMostlyFree({ minFreeBytes: 100 * 1024 * 1024 })).toBeNull();
  });

  it("garde les données intactes", () => {
    store.upsert("garde.md", [1, 0, 0]);
    fillThenEmpty(20);
    store.upsert("garde.md", [1, 0, 0]);

    store.compactIfMostlyFree({ minFreeBytes: 1024 * 1024 });

    expect(store.search([1, 0, 0], 1)[0]?.path).toBe("garde.md");
  });

  it("renonce sans planter quand un lecteur tient l'index, la prochaine fois suffira", () => {
    store.close();
    store = new VectorStore(dbPath, { busyTimeoutMs: 50 });
    fillThenEmpty(20);
    const reader = new DatabaseSync(dbPath);
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM vectors").get();
    try {
      expect(store.compactIfMostlyFree({ minFreeBytes: 1024 * 1024 })).toBeNull();
    } finally {
      reader.exec("COMMIT");
      reader.close();
    }
  });
});
