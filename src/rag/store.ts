/**
 * Local, disposable vector index (problème 4, 13/08 — revised during
 * construction). Originally scoped as "SQLite + sqlite-vec"; built instead
 * on Node's built-in `node:sqlite` (experimental as of Node 22-24, but
 * zero third-party native dependency) with cosine similarity computed in JS
 * at query time. Embeddings were stored as JSON text until 10/12/2026, they
 * are Float32 blobs since (see encodeEmbedding). A memory corpus is
 * small enough (dozens to low hundreds of files) that a specialized native
 * vector index buys nothing but install fragility across OS/arch — exactly
 * the kind of heavy infra this project avoids everywhere else.
 *
 * Never committed to the hub, never synced — this file is a derived,
 * disposable index rebuilt from the hub's markdown files, per problème 4.
 */

// Static `import ... from "node:sqlite"` trips up Vite/Vitest's module
// resolution — this builtin is too recent (Node 22.5+, still experimental)
// to be in its known-builtins list, so it tries to resolve "sqlite" as a
// package and fails. process.getBuiltinModule() fetches it directly from
// the runtime, bypassing that resolution entirely.
const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
// Type-only import: erased at compile time, so it never hits Vite's runtime
// module resolution (only the value above does, hence the workaround).
type DatabaseSyncInstance = InstanceType<typeof import("node:sqlite").DatabaseSync>;

export interface SearchResult {
  path: string;
  score: number;
  /** Set only on brainSearch()'s collapsed-to-file-level results (never on
   *  the raw chunk-granularity results this same type is used for inside
   *  VectorStore.search()) — the id of the specific chunk that produced
   *  this file's score, so callers that need the actual matching text
   *  (not just "this file is relevant") can fetch just that chunk instead
   *  of re-scanning the whole file. See search.ts's brainSearch(). */
  chunkId?: string;
}

export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const ai = a[i] ?? 0;
    const bi = b[i] ?? 0;
    dot += ai * bi;
    normA += ai * ai;
    normB += bi * bi;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * 10/12/2026 : stored as raw Float32 bytes, not JSON text. Measured on the
 * pro workstation's index (9 211 chunks): 74 MB of JSON (8 KB per 384-dim
 * vector) cost 1.3 to 3 s to read and parse on every recall, against 0.09 s
 * for the same vectors as blobs (19 MB). Float32 loses nothing: the model
 * outputs Float32 in the first place.
 *
 * The column keeps its TEXT declaration: SQLite never converts a BLOB stored
 * in a TEXT column, so an index written by 0.1.17 or earlier stays readable
 * row by row (decodeEmbedding takes both) until migrateTextEmbeddings()
 * rewrites it, under the refresh lock.
 */
export function encodeEmbedding(embedding: ArrayLike<number>): Uint8Array {
  return new Uint8Array(Float32Array.from(embedding).buffer);
}

export function decodeEmbedding(stored: unknown): Float32Array {
  if (typeof stored === "string") return Float32Array.from(JSON.parse(stored) as number[]);
  if (stored instanceof Uint8Array) {
    // Copied, not viewed: a Float32Array view needs a 4-byte aligned offset,
    // which nothing guarantees about the buffer SQLite hands back.
    return new Float32Array(stored.buffer.slice(stored.byteOffset, stored.byteOffset + stored.byteLength));
  }
  throw new Error(`synapse: vecteur d'index illisible (type ${typeof stored})`);
}

/** Every vector of the index in one contiguous matrix, row i belonging to
 *  paths[i]: what a long-lived reader keeps in memory instead of querying
 *  SQLite on each search. Norms are computed once, at load. */
export interface VectorMatrix {
  paths: string[];
  dim: number;
  matrix: Float32Array;
  norms: Float32Array;
}

/** Cosine of `query` against every row, best `topK` first: the same ranking
 *  as VectorStore.search, without touching SQLite. */
export function searchMatrix(vectors: VectorMatrix, query: ArrayLike<number>, topK: number): SearchResult[] {
  const { paths, dim, matrix, norms } = vectors;
  let queryNorm = 0;
  for (let i = 0; i < dim; i++) queryNorm += (query[i] ?? 0) ** 2;
  if (queryNorm === 0 || paths.length === 0) return [];
  queryNorm = Math.sqrt(queryNorm);
  const scored: SearchResult[] = paths.map((path, row) => {
    const offset = row * dim;
    let dot = 0;
    for (let i = 0; i < dim; i++) dot += (query[i] ?? 0) * (matrix[offset + i] ?? 0);
    const norm = norms[row] ?? 0;
    return { path, score: norm === 0 ? 0 : dot / (queryNorm * norm) };
  });
  return scored.sort((a, b) => b.score - a.score).slice(0, topK);
}

export interface VectorStoreOptions {
  /** Temps d'attente (ms) sur un verrou SQLite tenu par un autre processus
   *  avant de lever « database is locked ». Backlog 51 (16/10/2026) : depuis
   *  que la reconstruction tourne dans un hook Stop asynchrone, le hook de
   *  rappel (UserPromptSubmit) peut lire pendant qu'un autre processus écrit.
   *  Les verrous d'écriture sont courts (un upsert à la fois) : attendre un
   *  peu suffit, échouer immédiatement dégraderait le rappel en `{}` pour rien. */
  busyTimeoutMs?: number;
}

const DEFAULT_BUSY_TIMEOUT_MS = 5000;

/** Below this, a rewrite of the file buys nothing worth its disk writes. */
const DEFAULT_MIN_FREE_BYTES = 1024 * 1024;

export interface IndexCompaction {
  beforeBytes: number;
  afterBytes: number;
}

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

function isBusy(err: unknown): boolean {
  const code = (err as { errcode?: number }).errcode;
  return code === SQLITE_BUSY || code === SQLITE_LOCKED;
}

export class VectorStore {
  private db: DatabaseSyncInstance;
  private closed = false;

  constructor(dbPath: string, options: VectorStoreOptions = {}) {
    this.db = new DatabaseSync(dbPath);
    // PRAGMA plutôt que l'option `timeout` du constructeur : elle n'existe que
    // sur les Node récents, le PRAGMA marche sur tout node:sqlite.
    this.db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS))}`);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS vectors (
        path TEXT PRIMARY KEY,
        embedding TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT
      );
      CREATE TABLE IF NOT EXISTS file_hashes (
        path TEXT PRIMARY KEY,
        hash TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pending_chunks (
        chunk_id TEXT PRIMARY KEY,
        source_path TEXT NOT NULL,
        file_hash TEXT NOT NULL,
        embedding TEXT NOT NULL
      );
    `);
  }

  upsert(path: string, embedding: number[]): void {
    this.db
      .prepare("INSERT INTO vectors (path, embedding) VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET embedding = excluded.embedding")
      .run(path, encodeEmbedding(embedding));
  }

  search(queryEmbedding: ArrayLike<number>, topK: number): SearchResult[] {
    return searchMatrix(this.loadVectorMatrix(), queryEmbedding, topK);
  }

  loadVectorMatrix(): VectorMatrix {
    const rows = this.db.prepare("SELECT path, embedding FROM vectors").all() as Array<{ path: string; embedding: unknown }>;
    const decoded = rows.map((row) => decodeEmbedding(row.embedding));
    const dim = decoded.reduce((max, vector) => Math.max(max, vector.length), 0);
    const matrix = new Float32Array(rows.length * dim);
    const norms = new Float32Array(rows.length);
    decoded.forEach((vector, row) => {
      matrix.set(vector, row * dim);
      let sum = 0;
      for (const x of vector) sum += x * x;
      norms[row] = Math.sqrt(sum);
    });
    return { paths: rows.map((row) => row.path), dim, matrix, norms };
  }

  /** Rewrites as Float32 blobs every vector still stored as JSON text (an
   *  index built by 0.1.17 or earlier), in one transaction. Returns how many
   *  rows changed: zero on every run after the first. Only the refresh calls
   *  it, under the refresh lock. */
  migrateTextEmbeddings(): number {
    const tables = [
      { name: "vectors", key: "path" },
      { name: "pending_chunks", key: "chunk_id" },
    ];
    let migrated = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const { name, key } of tables) {
        const rows = this.db
          .prepare(`SELECT ${key} AS id, embedding FROM ${name} WHERE typeof(embedding) = 'text'`)
          .all() as Array<{ id: string; embedding: string }>;
        const update = this.db.prepare(`UPDATE ${name} SET embedding = ? WHERE ${key} = ?`);
        for (const row of rows) update.run(encodeEmbedding(decodeEmbedding(row.embedding)), row.id);
        migrated += rows.length;
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return migrated;
  }

  /** Wipes vectors, file hashes, AND the stored fingerprint — found 14/08
   *  (code review) missing the fingerprint reset: without it, a caller that
   *  clears the store and then calls rebuildIfStale() on an unchanged
   *  corpus would see the OLD fingerprint still match, skip rebuilding
   *  entirely, and be left with a silently empty index.
   *
   *  Reused 16/10/2026 (backlog #50) as the whole-store invalidation for an
   *  embedder identity change (see getEmbedderIdentity/setEmbedderIdentity
   *  above and search.ts's rebuildIfStale): that is EXACTLY the scenario
   *  this doc comment already describes — clear the store, then rely on
   *  rebuildIfStale() on a corpus that may be byte-identical to force a
   *  full re-embed. No second method needed for the same job; the meta
   *  table wipe here also drops the identity row itself, so the caller
   *  must call setEmbedderIdentity() again right after clear(). */
  clear(): void {
    this.db.exec("DELETE FROM vectors");
    this.db.exec("DELETE FROM file_hashes");
    this.db.exec("DELETE FROM meta");
    this.db.exec("DELETE FROM pending_chunks");
  }

  /** Removes every chunk belonging to one source file — both the bare
   *  "path" row (short files, no suffix) and any "path#N" rows (chunked
   *  files). Used by incremental rebuilds before re-embedding a changed
   *  file, and when a file disappears from the corpus entirely. */
  deleteChunksForSourcePath(sourcePath: string): void {
    this.db.prepare("DELETE FROM vectors WHERE path = ? OR path LIKE ?").run(sourcePath, `${sourcePath}#%`);
  }

  /** Swaps a source file's chunks and content hash in ONE transaction: a
   *  refresh stopped or killed halfway leaves that file exactly as it was
   *  indexed before, never half-deleted (17/11/2026). */
  replaceFileChunks(sourcePath: string, chunks: Array<{ chunkId: string; embedding: number[] }>, hash: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.deleteChunksForSourcePath(sourcePath);
      for (const chunk of chunks) this.upsert(chunk.chunkId, chunk.embedding);
      this.setFileHash(sourcePath, hash);
      this.db.prepare("DELETE FROM pending_chunks WHERE source_path = ?").run(sourcePath);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Embeddings of a file whose rebuild was cut short, kept OUT of the
   *  searchable index until the whole file is ready (see replaceFileChunks).
   *  What was embedded for another version of the file is dropped: chunk
   *  ids are positional, the same id would carry different text. */
  resumePendingChunks(sourcePath: string, fileHash: string): Map<string, number[]> {
    this.db.prepare("DELETE FROM pending_chunks WHERE source_path = ? AND file_hash <> ?").run(sourcePath, fileHash);
    const rows = this.db
      .prepare("SELECT chunk_id, embedding FROM pending_chunks WHERE source_path = ?")
      .all(sourcePath) as Array<{ chunk_id: string; embedding: unknown }>;
    return new Map(rows.map((r) => [r.chunk_id, Array.from(decodeEmbedding(r.embedding))]));
  }

  savePendingChunks(sourcePath: string, fileHash: string, chunks: Array<{ chunkId: string; embedding: number[] }>): void {
    if (chunks.length === 0) return;
    const insert = this.db.prepare(
      "INSERT INTO pending_chunks (chunk_id, source_path, file_hash, embedding) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(chunk_id) DO UPDATE SET source_path = excluded.source_path, file_hash = excluded.file_hash, embedding = excluded.embedding",
    );
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const chunk of chunks) insert.run(chunk.chunkId, sourcePath, fileHash, encodeEmbedding(chunk.embedding));
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  discardPendingChunks(): void {
    this.db.exec("DELETE FROM pending_chunks");
  }

  pendingChunkCount(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM pending_chunks").get() as { n: number }).n;
  }

  /** path -> content hash, for every source file currently indexed —
   *  the incremental rebuild's basis for "what changed since last time". */
  getFileHashes(): Record<string, string> {
    const rows = this.db.prepare("SELECT path, hash FROM file_hashes").all() as Array<{ path: string; hash: string }>;
    return Object.fromEntries(rows.map((r) => [r.path, r.hash]));
  }

  setFileHash(path: string, hash: string): void {
    this.db
      .prepare("INSERT INTO file_hashes (path, hash) VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET hash = excluded.hash")
      .run(path, hash);
  }

  deleteFileHash(path: string): void {
    this.db.prepare("DELETE FROM file_hashes WHERE path = ?").run(path);
  }

  getFingerprint(): string | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'fingerprint'").get() as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  setFingerprint(fingerprint: string): void {
    this.db
      .prepare("INSERT INTO meta (key, value) VALUES ('fingerprint', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(fingerprint);
  }

  /** Size and modification time of every corpus file the last time the index
   *  was found current (see searchHub.ts/refreshHubIndex): lets an unchanged
   *  corpus be recognised without opening a single file. Same meta table, so
   *  clear() drops it along with the fingerprint. */
  getStatManifest(): string | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'statManifest'").get() as { value: string } | undefined;
    return row?.value ?? null;
  }

  setStatManifest(manifest: string): void {
    this.db
      .prepare("INSERT INTO meta (key, value) VALUES ('statManifest', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(manifest);
  }

  /** Who produced the stored vectors — DEFAULT_MODEL_ID plus the installed
   *  @huggingface/transformers version (see embeddingProvider.ts's
   *  getEmbedderIdentity). `null` covers both "never set" (every index built
   *  before backlog #50, 16/10/2026) and "wiped by clear()" — both cases
   *  must read as "unknown producer, don't trust these vectors", which is
   *  exactly how rebuildIfStale() (search.ts) treats a non-match. Same
   *  meta key/value table as getFingerprint/setFingerprint — no schema
   *  migration needed for a store an older plugin version already created. */
  getEmbedderIdentity(): string | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'embedderIdentity'").get() as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  setEmbedderIdentity(id: string): void {
    this.db
      .prepare("INSERT INTO meta (key, value) VALUES ('embedderIdentity', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(id);
  }

  /**
   * SQLite reuses freed pages but never gives the space back (18/11/2026: 204
   * of 278.6 Mo free on the pro workstation). A VACUUM rewrites the file, so
   * only when more than half of it is free and that is worth the rewrite.
   * Null when there was not enough to reclaim, or when another connection
   * holds the index: the next refresh tries again.
   */
  compactIfMostlyFree({ minFreeBytes = DEFAULT_MIN_FREE_BYTES }: { minFreeBytes?: number } = {}): IndexCompaction | null {
    const pageSize = this.pragmaNumber("page_size");
    const pages = this.pragmaNumber("page_count");
    const freePages = this.pragmaNumber("freelist_count");
    if (freePages * 2 <= pages || freePages * pageSize < minFreeBytes) return null;
    try {
      this.db.exec("VACUUM");
    } catch (err) {
      if (isBusy(err)) return null;
      throw err;
    }
    return { beforeBytes: pages * pageSize, afterBytes: this.pragmaNumber("page_count") * pageSize };
  }

  private pragmaNumber(name: string): number {
    return Number(Object.values(this.db.prepare(`PRAGMA ${name}`).get() ?? {})[0]);
  }

  /** Idempotent on purpose: callers (tests, cleanup paths) shouldn't have to
   *  track whether close() was already called. */
  close(): void {
    if (this.closed) return;
    this.db.close();
    this.closed = true;
  }
}
