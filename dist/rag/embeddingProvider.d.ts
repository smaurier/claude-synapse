/**
 * Real local embedding, wired 13/08 after the design decision (problème 4)
 * and the user's push-back on trusting a character-count estimate ("il
 * faudrait avoir une méthode sûre"). Uses transformers.js (WASM, no native
 * binary per OS/arch — same reasoning that led to node:sqlite over
 * sqlite-vec).
 *
 * Model swapped 14/08 from all-MiniLM-L6-v2 to paraphrase-multilingual-
 * MiniLM-L12-v2: the original choice is English-only by training data
 * (verified against its model card — no French, no multilingual claim
 * anywhere in it), while the user's real corpus is 100% French. Same 384-dim
 * output (no downstream schema change), but a real trade-off: max sequence
 * length drops from 256 to 128, so the chunking budget below is smaller and
 * was re-validated from scratch, not just halved by assumption.
 *
 * Chunking here is ALWAYS token-aware (tokenChunk.ts), never the character
 * heuristic in chunk.ts — this is the one place with a real tokenizer
 * available, so there is no reason to estimate.
 */
import type { Chunk } from "./chunk.js";
export { DEFAULT_MODEL_ID, defaultModelCacheDir, ensurePinnedEmbeddingModel, getEmbedderIdentity } from "./embedderIdentity.js";
/** À appeler AVANT le premier chargement du modèle (les promesses ci-dessous
 *  sont paresseuses, donc avant le premier embedLocal/chunkFileForEmbedding).
 *  Un test de contrat (tests/modelCache.test.ts) vérifie que chaque module de
 *  src/commands qui atteint l'embedding fait cet appel. */
export declare function useModelCacheDir(dir: string): void;
/** Token-aware chunking backed by the real model's tokenizer — chunk
 *  boundaries are exact, not estimated from a chars-per-token ratio. */
export declare function chunkFileForEmbedding(path: string, content: string): Promise<Chunk[]>;
/**
 * Embeds one chunk of text. Includes a defensive check even though
 * chunkFileForEmbedding() should make it unreachable: if a chunk somehow
 * still exceeds the model's window (e.g. called directly with unchunked
 * text), warn loudly instead of letting the model truncate in silence.
 */
export declare function embedLocal(text: string): Promise<number[]>;
/** At most this many windows of a long prompt are embedded: past four, the
 *  cost grows (each window is a model pass) and a prompt that long is
 *  usually a pasted document, whose gist four spread windows already carry. */
export declare const MAX_QUERY_WINDOWS = 4;
/** `max` items spread evenly over `items`, first and last included. */
export declare function spreadPick<T>(items: T[], max: number): T[];
/** Mean of unit vectors laid end to end in `data`, normalised again. */
export declare function meanUnitVector(data: ArrayLike<number>, rows: number, dim: number): number[];
/**
 * Embeds a PROMPT, as opposed to a corpus chunk (10/12/2026).
 *
 * A prompt went to the model whole. The tokenizer cuts at 512 tokens
 * (model_max_length), but the model was trained on 128: between the two it
 * works outside what it learnt, and that cost 1 to 2 s per long prompt on
 * the pro workstation; past 512 the end of the prompt was simply dropped.
 * The corpus has always been cut into windows of MAX_CONTENT_TOKENS, so the
 * prompt is now cut the same way, at most MAX_QUERY_WINDOWS windows spread
 * over the whole text, and their vectors averaged. A prompt that fits in one
 * window is embedded exactly as before.
 *
 * Measured the same day on a long prompt (notes, then a question at the end)
 * against the memory it was about: 0.24 sent whole, below MIN_SCORE 0.45 so
 * no recall at all; 0.51 cut into windows.
 */
export declare function embedQuery(text: string): Promise<number[]>;
