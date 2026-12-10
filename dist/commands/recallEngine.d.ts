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
    log?: (message: string) => void;
}
/** Characters kept from each end of a longer prompt (a pasted log, a whole
 *  document): tokenizing it all would hold the server's thread for nothing,
 *  only 4 windows are embedded (embedQuery) and an exact match of a text
 *  that long cannot happen. */
export declare const PROMPT_CAP_CHARS = 16000;
export declare function capPrompt(prompt: string): string;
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
    recall(rawPrompt: string): Promise<Record<string, string>>;
    /** Never throws for the index: an index that cannot be read right now
     *  (a refresh holding it, a model pin mismatch, a damaged file) leaves the
     *  previous copy in service, or none, and exact matches still work. The
     *  stamp is not recorded, so the next prompt tries again. */
    private load;
    private readIndex;
    private embed;
}
