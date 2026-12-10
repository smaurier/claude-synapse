/**
 * Turns a hub directory into the CorpusFile[] shape search.ts expects — the
 * missing piece between LocalConfig.hubClonePath (problème 2) and the RAG
 * pipeline (problème 4), needed before any real CLI entrypoint can exist.
 *
 * Recursively walks .md files, skipping directories that never hold memory
 * content: .git (repo internals), node_modules (shouldn't exist in a memory
 * hub, but defensive), .synapse (this plugin's own derived index/config —
 * indexing it would mean re-embedding our own housekeeping files instead of
 * the user's actual memory).
 *
 * Deliberately NOT wired to SharedConfig.refreshProjectsExclusions: that
 * field's format is still an open backlog item for a different concern
 * (which project slugs the multi-slug refresh scans, problème 6) — borrowing
 * an undefined contract for a purpose it wasn't scoped for would just move
 * the ambiguity here instead of resolving it.
 *
 * Paths are returned relative to rootDir, with forward slashes on every
 * platform: they become chunk ids and are shown to the user in search
 * results, so they need to stay stable and readable regardless of which
 * machine built the index — not tied to an absolute, machine-specific clone
 * location.
 */
import type { CorpusFile } from "./hash.js";
export interface CorpusEntry {
    path: string;
    absolutePath: string;
    size: number;
    mtimeMs: number;
}
/**
 * Every corpus file with its size and modification time, without opening
 * one. Measured 10/12/2026 on the pro workstation (362 files, 4 MB): 10 to
 * 20 ms, against 0.8 s to READ them on a quiet machine and up to 11.5 s under
 * load, the corporate antivirus scanning each file as it is opened. Whoever
 * reads the corpus often (the refresh, the recall server) asks this first.
 */
export declare function statCorpus(rootDir: string): CorpusEntry[];
export declare function loadCorpus(rootDir: string): CorpusFile[];
/** One string that changes whenever a corpus file is added, removed,
 *  resized or rewritten, computed from statCorpus alone. */
export declare function corpusStatManifest(rootDir: string, entries: CorpusEntry[]): string;
/**
 * The corpus kept in memory by a long-lived process, re-reading only the
 * files whose size or modification time changed since the last load (see
 * statCorpus for why opening files is what costs).
 */
export declare class CorpusCache {
    private readonly cache;
    /** Files actually opened since this cache was created: what a test counts. */
    filesRead: number;
    load(rootDir: string): CorpusFile[];
}
/**
 * The corpusRoot-aware entrypoint: what searchHub / hybridSearchHub /
 * refreshHubIndex / brainStatus / runBrainLint / synapseDoctor actually
 * call. loadCorpus() itself stays a plain "walk this directory" primitive
 * (still used directly by tests and anywhere the caller already knows the
 * exact directory to scan) — this is the one place that also asks "which
 * directory, for THIS hub" via SharedConfig.corpusRoot (added 24/08,
 * "adopt an existing directory as hub" — see resolveCorpusRoot's own doc
 * comment).
 *
 * The last three callers were added to this list on 03/10, after a real
 * hub (corpusRoot "memory", plus archive/ and interview folders at the
 * root) showed /brain-lint reporting 106 of its 107 errors against files
 * that are not memories at all. Going through loadCorpus() directly isn't
 * a shortcut — it's a second, divergent answer to "what is the corpus".
 */
export declare function loadHubCorpus(hubClonePath: string): CorpusFile[];
