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

import { AutoTokenizer, env, pipeline, type FeatureExtractionPipeline, type PreTrainedTokenizer } from "@huggingface/transformers";
import { chunkFileByTokens, type Tokenizer } from "./tokenChunk.js";
import type { Chunk } from "./chunk.js";
import { mkdirSync } from "node:fs";
import { DEFAULT_MODEL_ID } from "./embedderIdentity.js";

export { DEFAULT_MODEL_ID, defaultModelCacheDir, ensurePinnedEmbeddingModel, getEmbedderIdentity } from "./embedderIdentity.js";

const MODEL_ID = DEFAULT_MODEL_ID;
const MODEL_MAX_TOKENS = 128;
// This tokenizer (XLM-R sentencepiece, cased, no accent-stripping) round-
// trips much more cleanly than all-MiniLM-L6-v2's uncased WordPiece one: a
// flat reserve of 4 tokens for special tokens ([CLS]/[SEP] etc.) was enough
// — verified 14/08 with scripts/validate-chunking.mjs against the ENTIRE
// real memory corpus (104 files, 1380 chunks at this budget), zero
// violations. (The old model needed 16, not 2, for the same reason in
// reverse: its decode step lowercases/strips accents, shifting subword
// boundaries on re-encode — this model doesn't do that normalization.)
const SPECIAL_TOKEN_RESERVE = 4;
const MAX_CONTENT_TOKENS = MODEL_MAX_TOKENS - SPECIAL_TOKEN_RESERVE;
const OVERLAP_TOKENS = 16;

/** À appeler AVANT le premier chargement du modèle (les promesses ci-dessous
 *  sont paresseuses, donc avant le premier embedLocal/chunkFileForEmbedding).
 *  Un test de contrat (tests/modelCache.test.ts) vérifie que chaque module de
 *  src/commands qui atteint l'embedding fait cet appel. */
export function useModelCacheDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
  env.cacheDir = dir;
}

let tokenizerPromise: Promise<PreTrainedTokenizer> | null = null;
let extractorPromise: Promise<FeatureExtractionPipeline> | null = null;

async function getTokenizer(): Promise<PreTrainedTokenizer> {
  // A failed load is forgotten, not cached: in a long-lived process (the
  // recall server) one transient failure would otherwise fail every later
  // call until the process died.
  tokenizerPromise ??= AutoTokenizer.from_pretrained(MODEL_ID).catch((err: unknown) => {
    tokenizerPromise = null;
    throw err;
  });
  return tokenizerPromise;
}

async function getExtractor(): Promise<FeatureExtractionPipeline> {
  // dtype: "q8" — measured 14/08: the default (fp32) weights are 470MB and
  // took ~5min to download; the int8-quantized variant is ~120MB and loads
  // in ~50s. A plugin meant to stay light shouldn't default to the heavy
  // variant. Same 384-dim output; not re-validated for embedding-quality
  // loss vs fp32 (quantization is a known, generally small trade-off for
  // sentence-similarity tasks, but that's an assumption, not measured here).
  extractorPromise ??= pipeline("feature-extraction", MODEL_ID, { dtype: "q8" }).catch((err: unknown) => {
    extractorPromise = null;
    throw err;
  });
  return extractorPromise;
}

function toTokenizerAdapter(tokenizer: PreTrainedTokenizer): Tokenizer {
  return {
    // add_special_tokens: false — the windowing budget (MAX_CONTENT_TOKENS)
    // is a content-only budget; the +2 [CLS]/[SEP] get added back by the
    // real embedding call later, and are already reserved for.
    encode: (text: string) => tokenizer.encode(text, { add_special_tokens: false }),
    decode: (ids: number[]) => tokenizer.decode(ids, { skip_special_tokens: true }),
  };
}

/** Token-aware chunking backed by the real model's tokenizer — chunk
 *  boundaries are exact, not estimated from a chars-per-token ratio. */
export async function chunkFileForEmbedding(path: string, content: string): Promise<Chunk[]> {
  const tokenizer = await getTokenizer();
  return chunkFileByTokens(path, content, toTokenizerAdapter(tokenizer), MAX_CONTENT_TOKENS, OVERLAP_TOKENS);
}

/**
 * Embeds one chunk of text. Includes a defensive check even though
 * chunkFileForEmbedding() should make it unreachable: if a chunk somehow
 * still exceeds the model's window (e.g. called directly with unchunked
 * text), warn loudly instead of letting the model truncate in silence.
 */
export async function embedLocal(text: string): Promise<number[]> {
  const tokenizer = await getTokenizer();
  const tokenCount = tokenizer.encode(text).length; // default: WITH special tokens, matches what the model actually sees
  if (tokenCount > MODEL_MAX_TOKENS) {
    console.warn(
      `synapse: un texte de ${tokenCount} tokens dépasse la limite du modèle (${MODEL_MAX_TOKENS}) ` +
        `et sera tronqué par le modèle — ne devrait pas arriver si le texte vient de ` +
        `chunkFileForEmbedding(). À investiguer si ce message apparaît.`,
    );
  }

  const extractor = await getExtractor();
  const output = await extractor(text, { pooling: "mean", normalize: true });
  return Array.from(output.data as Float32Array);
}

/** At most this many windows of a long prompt are embedded: past four, the
 *  cost grows (each window is a model pass) and a prompt that long is
 *  usually a pasted document, whose gist four spread windows already carry. */
export const MAX_QUERY_WINDOWS = 4;

/** `max` items spread evenly over `items`, first and last included. */
export function spreadPick<T>(items: T[], max: number): T[] {
  if (items.length <= max) return items;
  if (max <= 1) return items.slice(0, max);
  return Array.from({ length: max }, (_, i) => items[Math.round((i * (items.length - 1)) / (max - 1))] as T);
}

/** Mean of unit vectors laid end to end in `data`, normalised again. */
export function meanUnitVector(data: ArrayLike<number>, rows: number, dim: number): number[] {
  const mean = new Array<number>(dim).fill(0);
  for (let row = 0; row < rows; row++) for (let i = 0; i < dim; i++) mean[i]! += data[row * dim + i] ?? 0;
  const norm = Math.sqrt(mean.reduce((sum, x) => sum + x * x, 0));
  return norm === 0 ? mean : mean.map((x) => x / norm);
}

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
export async function embedQuery(text: string): Promise<number[]> {
  const tokenizer = await getTokenizer();
  const windows = chunkFileByTokens("prompt", text, toTokenizerAdapter(tokenizer), MAX_CONTENT_TOKENS, OVERLAP_TOKENS);
  if (windows.length <= 1) return embedLocal(text);
  const picked = spreadPick(windows, MAX_QUERY_WINDOWS).map((w) => w.text);
  const extractor = await getExtractor();
  const output = await extractor(picked, { pooling: "mean", normalize: true });
  const dim = output.dims.at(-1) ?? 0;
  return meanUnitVector(output.data as Float32Array, picked.length, dim);
}
