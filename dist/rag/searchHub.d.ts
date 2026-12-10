/**
 * Chains a hub directory on disk straight to search results — the core of
 * the real CLI entrypoint (bin/brain-search), everything except resolving
 * where LocalConfig itself lives on disk (deferred to packaging: that's a
 * separate, still-undecided question, not something to invent here).
 *
 * The index db lives at <hub>/.synapse/index.sqlite — inside the hub but
 * already excluded from both git (.gitignore) and the corpus walk
 * (corpus.ts's SKIP_DIRS), so it never gets synced or re-indexed as if it
 * were a memory file.
 */
import { type IndexCompaction, type SearchResult } from "./store.js";
import { type RebuildOutcome } from "./search.js";
/** Only the refresh hook calls this, under the refresh lock: one process of
 *  the workstation rewrites the file, never a search in the middle of one. */
export declare function compactHubIndex(hubClonePath: string): IndexCompaction | null;
export interface SearchHubOptions {
    /** `false` : interroger l'index tel quel, sans jamais le reconstruire.
     *  Réservé aux appelants à budget de temps borné (hook UserPromptSubmit) ;
     *  la reconstruction reste au SessionStart et au hook Stop asynchrone.
     *  Backlog 51 (16/10/2026). Défaut `true` : comportement historique de
     *  /brain-search (reconstruction paresseuse si le corpus a changé). */
    refreshIndex?: boolean;
}
export declare function searchHub(hubClonePath: string, query: string, topK?: number, options?: SearchHubOptions): Promise<SearchResult[]>;
export interface RefreshHubIndexOptions {
    /** See rebuildIfStale: cuts the rebuild short, keeps what is finished. */
    shouldStop?: () => boolean;
    /** Runs once, only when something really has to be embedded, before the
     *  embedding library is loaded: where the caller points the model cache. */
    beforeEmbedding?: () => void | Promise<void>;
}
export interface RefreshHubOutcome extends RebuildOutcome {
    /** Vectors rewritten from JSON text to Float32 blobs (store.ts): non-zero
     *  only on the first refresh after an upgrade from 0.1.17 or earlier. */
    vectorsMigrated: number;
}
/** Rebuilds the hub's index if the corpus changed since last time, without
 *  running a search — what the SessionStart refresh hook calls. Same store
 *  location and staleness rule as searchHub(), just without a query.
 *
 *  10/12/2026 : an unchanged corpus is recognised from file sizes and
 *  modification times alone (statCorpus), before any file is opened. Reading
 *  the 362 files of the pro workstation's hub cost up to 11.5 s under load,
 *  and the refresh found nothing to do in nearly every run. The stat
 *  manifest is the one taken BEFORE reading: a file written during a rebuild
 *  keeps a different modification time, so the next run checks it again. */
export declare function refreshHubIndex(hubClonePath: string, options?: RefreshHubIndexOptions): Promise<RefreshHubOutcome>;
