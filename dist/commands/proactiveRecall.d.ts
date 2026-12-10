/**
 * Proactively surfaces relevant hub memories before Claude generates a
 * response (UserPromptSubmit hook). Same fail-silent posture as every
 * other hook command: any missing config, absent hub, or scoring that
 * returns nothing degrades to an empty output — never an error that
 * blocks the session.
 *
 * Design choices fixed here rather than left configurable:
 *  - MIN_SCORE 0.45 : measured on a real hub (14/08 calibration run,
 *    same session that found "LEP" missed by pure semantic search) —
 *    below this, results were consistently off-topic on that corpus.
 *  - MAX_RESULTS 5 : inject at most 5 paths; more fragments context
 *    without adding signal when scores are already weak.
 *  - MIN_PROMPT_WORDS 5 : see recallPrompt.ts.
 *
 * Exact matches (findExactMatches inside mergeHybridResults) are always
 * kept regardless of score: a literal hit in the corpus is signal the
 * semantic model might miss on short or domain-specific terms.
 *
 * 10/12/2026 : this module only scores and formats. The search itself runs
 * in the resident recall server (recallEngine.ts, recallServer.ts); the
 * hook only talks to it (proactiveRecallCli.ts).
 */
import type { HybridResult } from "../rag/hybridSearch.js";
import type { CorpusFile } from "../rag/hash.js";
export { shouldSkip } from "./recallPrompt.js";
/** Candidates scored before the MIN_SCORE filter: the contradiction scan
 *  looks at all of them (see formatContradictionWarnings). */
export declare const RECALL_CANDIDATES: number;
export declare function hasStrictNegationMarker(content: string): boolean;
/** Only meaningful when checked against a chunk-scoped passage, not a whole
 *  file — see the module doc. */
export declare function hasBroadNegationMarker(content: string): boolean;
/** Isolates just the chunk that actually matched (chunkId, from
 *  hybridSearchHub — see search.ts's brainSearch), instead of scanning an
 *  entire file. Re-chunks at call time rather than persisting chunk text in
 *  the vector store (chunkFile is a pure, deterministic function of
 *  path+content — cheap to recompute, and avoids growing the store's
 *  on-disk format for a single caller's need). Falls back to the whole
 *  content when there's no chunkId (exact matches) or it doesn't match any
 *  real chunk (defensive — should not normally happen). */
export declare function extractChunkText(sourcePath: string, content: string, chunkId: string | undefined): string;
/** Checked against the raw candidate set (before filterAndFormatResults'
 *  MIN_SCORE gate) — deliberately not the same input, see module doc.
 *  Scoped to each result's matching chunk (via chunkId), not the whole
 *  file — see extractChunkText and the module doc's note on why a
 *  whole-file scan turned out to carry no signal on a real hub. */
export declare function formatContradictionWarnings(results: HybridResult[], corpusByPath: Map<string, string>): string | null;
export declare function filterAndFormatResults(results: HybridResult[]): string | null;
/** The hook output for a set of candidates: contradiction warnings first,
 *  then the memories that pass MIN_SCORE. `{}` when there is nothing to say. */
export declare function buildRecallOutput(results: HybridResult[], corpus: CorpusFile[]): Record<string, string>;
