/**
 * What the resident recall server does for each prompt (recallServer.ts),
 * with everything that costs kept in memory between prompts: the embedding
 * model (loaded once by embeddingProvider.ts), the index as one Float32
 * matrix (reloaded only when index.sqlite changes on disk), and the corpus
 * (re-read file by file, only when a file's size or date changed).
 *
 * Read-only, like the recall it replaces (backlog 51, 16/10/2026): it never
 * rebuilds the index, which belongs to the SessionStart and Stop refreshes.
 * A slightly stale index is the accepted price.
 */
export interface RecallEngineDeps {
    /** Turns the prompt into a query vector. Defaults to the real model. */
    embedQuery?: (text: string) => Promise<ArrayLike<number>>;
    /** Who produced the query vectors. Defaults to the installed model and
     *  library (embedderIdentity.ts); `null` means unverifiable. */
    embedderIdentity?: string | null;
}
export declare class RecallEngine {
    private readonly pluginDataDir;
    private readonly deps;
    private readonly corpusCache;
    private index;
    constructor(pluginDataDir: string, deps?: RecallEngineDeps);
    /** Index reloads since creation: what a test counts. */
    indexLoads: number;
    /** Corpus files actually opened since creation: what a test counts. */
    get corpusFilesRead(): number;
    /** Loads the model, the index and the corpus before the first prompt. */
    warm(): Promise<void>;
    recall(prompt: string): Promise<Record<string, string>>;
    private load;
    private readIndex;
    private embed;
}
