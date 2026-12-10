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

import { statSync } from "node:fs";
import { join } from "node:path";
import { defaultLocalConfigPath, readLocalConfig, resolveCorpusRoot } from "../config/config.js";
import { CorpusCache } from "../rag/corpus.js";
import { defaultModelCacheDir, ensurePinnedEmbeddingModel, getEmbedderIdentity } from "../rag/embedderIdentity.js";
import type { CorpusFile } from "../rag/hash.js";
import { mergeHybridResults } from "../rag/hybridSearch.js";
import { collapseChunkResults } from "../rag/search.js";
import { searchMatrix, VectorStore, type VectorMatrix } from "../rag/store.js";
import { buildRecallOutput, RECALL_CANDIDATES } from "./proactiveRecall.js";
import { shouldSkip } from "./recallPrompt.js";

export interface RecallEngineDeps {
  /** Turns the prompt into a query vector. Defaults to the real model. */
  embedQuery?: (text: string) => Promise<ArrayLike<number>>;
  /** Who produced the query vectors. Defaults to the installed model and
   *  library (embedderIdentity.ts); `null` means unverifiable. */
  embedderIdentity?: string | null;
  log?: (message: string) => void;
}

const INDEX_BUSY_TIMEOUT_MS = 200;
/** Characters kept from each end of a longer prompt (a pasted log, a whole
 *  document): tokenizing it all would hold the server's thread for nothing,
 *  only 4 windows are embedded (embedQuery) and an exact match of a text
 *  that long cannot happen. */
export const PROMPT_CAP_CHARS = 16_000;

export function capPrompt(prompt: string): string {
  return prompt.length <= 2 * PROMPT_CAP_CHARS ? prompt : `${prompt.slice(0, PROMPT_CAP_CHARS)}\n${prompt.slice(-PROMPT_CAP_CHARS)}`;
}

interface LoadedIndex {
  stamp: string;
  vectors: VectorMatrix;
  /** False when the index was built by another embedder: comparing vectors
   *  from two spaces would be noise, not recall (same rule as searchIndex). */
  comparable: boolean;
}

const EMPTY_MATRIX: VectorMatrix = { paths: [], dim: 0, matrix: new Float32Array(0), norms: new Float32Array(0) };

function fileStamp(path: string): string {
  try {
    const { size, mtimeMs } = statSync(path);
    return `${size}:${mtimeMs}`;
  } catch {
    return "absent";
  }
}

export class RecallEngine {
  private readonly corpusCache = new CorpusCache();
  private index: LoadedIndex | null = null;

  constructor(
    private readonly pluginDataDir: string,
    private readonly deps: RecallEngineDeps = {},
  ) {}

  /** Index reloads since creation: what a test counts. */
  indexLoads = 0;

  /** Corpus files actually opened since creation: what a test counts. */
  get corpusFilesRead(): number {
    return this.corpusCache.filesRead;
  }

  /** Loads the model, the index and the corpus before the first prompt. */
  async warm(): Promise<void> {
    this.load(readLocalConfig(defaultLocalConfigPath(this.pluginDataDir)).hubClonePath);
    await this.embed("préchauffage du rappel de la mémoire");
  }

  async recall(rawPrompt: string): Promise<Record<string, string>> {
    if (shouldSkip(rawPrompt)) return {};
    const prompt = capPrompt(rawPrompt);
    const { hubClonePath } = readLocalConfig(defaultLocalConfigPath(this.pluginDataDir));
    const { corpus, index } = this.load(hubClonePath);
    const query = await this.embed(prompt);
    const semantic = index.comparable
      ? collapseChunkResults(searchMatrix(index.vectors, query, RECALL_CANDIDATES * 5), corpus, RECALL_CANDIDATES)
      : [];
    return buildRecallOutput(mergeHybridResults(corpus, prompt, semantic, RECALL_CANDIDATES), corpus);
  }

  /** Never throws for the index: an index that cannot be read right now
   *  (a refresh holding it, a model pin mismatch, a damaged file) leaves the
   *  previous copy in service, or none, and exact matches still work. The
   *  stamp is not recorded, so the next prompt tries again. */
  private load(hubClonePath: string): { corpus: CorpusFile[]; index: LoadedIndex } {
    const corpus = this.corpusCache.load(resolveCorpusRoot(hubClonePath));
    const indexPath = join(hubClonePath, ".synapse", "index.sqlite");
    const stamp = fileStamp(indexPath);
    if (this.index?.stamp !== stamp) {
      try {
        this.index = this.readIndex(hubClonePath, indexPath, stamp);
      } catch (err) {
        this.deps.log?.(`index illisible pour l'instant, ${this.index ? "copie précédente gardée" : "rappel exact seulement"} : ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { corpus, index: this.index ?? { stamp: "aucun", vectors: EMPTY_MATRIX, comparable: false } };
  }

  private readIndex(hubClonePath: string, indexPath: string, stamp: string): LoadedIndex {
    ensurePinnedEmbeddingModel(hubClonePath);
    if (stamp === "absent") return { stamp, vectors: EMPTY_MATRIX, comparable: false };
    // A short wait on a lock held by the refresh: this runs on the server's
    // only thread, and every session's handshake waits behind it.
    const store = new VectorStore(indexPath, { busyTimeoutMs: INDEX_BUSY_TIMEOUT_MS });
    try {
      const vectors = store.loadVectorMatrix();
      const identity = this.deps.embedderIdentity !== undefined ? this.deps.embedderIdentity : getEmbedderIdentity();
      this.indexLoads += 1;
      return { stamp, vectors, comparable: identity === null || store.getEmbedderIdentity() === identity };
    } finally {
      store.close();
    }
  }

  private async embed(text: string): Promise<ArrayLike<number>> {
    if (this.deps.embedQuery) return this.deps.embedQuery(text);
    // Imported on demand: the hook never loads this module, and the server
    // loads the embedding library once, here.
    const { embedQuery, useModelCacheDir } = await import("../rag/embeddingProvider.js");
    const pluginDataDir = this.pluginDataDir;
    useModelCacheDir(defaultModelCacheDir(pluginDataDir));
    return embedQuery(text);
  }
}
