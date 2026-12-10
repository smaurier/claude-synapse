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
export declare function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number;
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
export declare function encodeEmbedding(embedding: ArrayLike<number>): Uint8Array;
export declare function decodeEmbedding(stored: unknown): Float32Array;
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
export declare function searchMatrix(vectors: VectorMatrix, query: ArrayLike<number>, topK: number): SearchResult[];
export interface VectorStoreOptions {
    /** Temps d'attente (ms) sur un verrou SQLite tenu par un autre processus
     *  avant de lever « database is locked ». Backlog 51 (16/10/2026) : depuis
     *  que la reconstruction tourne dans un hook Stop asynchrone, le hook de
     *  rappel (UserPromptSubmit) peut lire pendant qu'un autre processus écrit.
     *  Les verrous d'écriture sont courts (un upsert à la fois) : attendre un
     *  peu suffit, échouer immédiatement dégraderait le rappel en `{}` pour rien. */
    busyTimeoutMs?: number;
}
export interface IndexCompaction {
    beforeBytes: number;
    afterBytes: number;
}
export declare class VectorStore {
    private db;
    private closed;
    constructor(dbPath: string, options?: VectorStoreOptions);
    upsert(path: string, embedding: number[]): void;
    search(queryEmbedding: ArrayLike<number>, topK: number): SearchResult[];
    loadVectorMatrix(): VectorMatrix;
    /** Rewrites as Float32 blobs every vector still stored as JSON text (an
     *  index built by 0.1.17 or earlier), in one transaction. Returns how many
     *  rows changed: zero on every run after the first. Only the refresh calls
     *  it, under the refresh lock. */
    migrateTextEmbeddings(): number;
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
    clear(): void;
    /** Removes every chunk belonging to one source file — both the bare
     *  "path" row (short files, no suffix) and any "path#N" rows (chunked
     *  files). Used by incremental rebuilds before re-embedding a changed
     *  file, and when a file disappears from the corpus entirely. */
    deleteChunksForSourcePath(sourcePath: string): void;
    /** Swaps a source file's chunks and content hash in ONE transaction: a
     *  refresh stopped or killed halfway leaves that file exactly as it was
     *  indexed before, never half-deleted (17/11/2026). */
    replaceFileChunks(sourcePath: string, chunks: Array<{
        chunkId: string;
        embedding: number[];
    }>, hash: string): void;
    /** Embeddings of a file whose rebuild was cut short, kept OUT of the
     *  searchable index until the whole file is ready (see replaceFileChunks).
     *  What was embedded for another version of the file is dropped: chunk
     *  ids are positional, the same id would carry different text. */
    resumePendingChunks(sourcePath: string, fileHash: string): Map<string, number[]>;
    savePendingChunks(sourcePath: string, fileHash: string, chunks: Array<{
        chunkId: string;
        embedding: number[];
    }>): void;
    discardPendingChunks(): void;
    pendingChunkCount(): number;
    /** path -> content hash, for every source file currently indexed —
     *  the incremental rebuild's basis for "what changed since last time". */
    getFileHashes(): Record<string, string>;
    setFileHash(path: string, hash: string): void;
    deleteFileHash(path: string): void;
    getFingerprint(): string | null;
    setFingerprint(fingerprint: string): void;
    /** Size and modification time of every corpus file the last time the index
     *  was found current (see searchHub.ts/refreshHubIndex): lets an unchanged
     *  corpus be recognised without opening a single file. Same meta table, so
     *  clear() drops it along with the fingerprint. */
    getStatManifest(): string | null;
    setStatManifest(manifest: string): void;
    /** Who produced the stored vectors — DEFAULT_MODEL_ID plus the installed
     *  @huggingface/transformers version (see embeddingProvider.ts's
     *  getEmbedderIdentity). `null` covers both "never set" (every index built
     *  before backlog #50, 16/10/2026) and "wiped by clear()" — both cases
     *  must read as "unknown producer, don't trust these vectors", which is
     *  exactly how rebuildIfStale() (search.ts) treats a non-match. Same
     *  meta key/value table as getFingerprint/setFingerprint — no schema
     *  migration needed for a store an older plugin version already created. */
    getEmbedderIdentity(): string | null;
    setEmbedderIdentity(id: string): void;
    /**
     * SQLite reuses freed pages but never gives the space back (18/11/2026: 204
     * of 278.6 Mo free on the pro workstation). A VACUUM rewrites the file, so
     * only when more than half of it is free and that is worth the rewrite.
     * Null when there was not enough to reclaim, or when another connection
     * holds the index: the next refresh tries again.
     */
    compactIfMostlyFree({ minFreeBytes }?: {
        minFreeBytes?: number;
    }): IndexCompaction | null;
    private pragmaNumber;
    /** Idempotent on purpose: callers (tests, cleanup paths) shouldn't have to
     *  track whether close() was already called. */
    close(): void;
}
