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

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { CorpusFile } from "./hash.js";
import { resolveCorpusRoot } from "../config/config.js";

const SKIP_DIRS = new Set([".git", "node_modules", ".synapse"]);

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
export function statCorpus(rootDir: string): CorpusEntry[] {
  const entries: CorpusEntry[] = [];
  walk(rootDir, rootDir, entries);
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

export function loadCorpus(rootDir: string): CorpusFile[] {
  return statCorpus(rootDir).map((entry) => ({ path: entry.path, content: readFileSync(entry.absolutePath, "utf8") }));
}

/** One string that changes whenever a corpus file is added, removed,
 *  resized or rewritten, computed from statCorpus alone. */
export function corpusStatManifest(rootDir: string, entries: CorpusEntry[]): string {
  const hash = createHash("sha256").update(rootDir).update("\0");
  for (const entry of entries) hash.update(`${entry.path}\t${entry.size}\t${entry.mtimeMs}\n`);
  return hash.digest("hex");
}

/**
 * The corpus kept in memory by a long-lived process, re-reading only the
 * files whose size or modification time changed since the last load (see
 * statCorpus for why opening files is what costs).
 */
export class CorpusCache {
  private readonly cache = new Map<string, { size: number; mtimeMs: number; content: string }>();
  /** Files actually opened since this cache was created: what a test counts. */
  filesRead = 0;

  load(rootDir: string): CorpusFile[] {
    const entries = statCorpus(rootDir);
    const seen = new Set<string>();
    const files = entries.map((entry): CorpusFile => {
      seen.add(entry.absolutePath);
      const cached = this.cache.get(entry.absolutePath);
      if (cached && cached.size === entry.size && cached.mtimeMs === entry.mtimeMs) return { path: entry.path, content: cached.content };
      const content = readFileSync(entry.absolutePath, "utf8");
      this.filesRead += 1;
      this.cache.set(entry.absolutePath, { size: entry.size, mtimeMs: entry.mtimeMs, content });
      return { path: entry.path, content };
    });
    for (const absolutePath of this.cache.keys()) if (!seen.has(absolutePath)) this.cache.delete(absolutePath);
    return files;
  }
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
export function loadHubCorpus(hubClonePath: string): CorpusFile[] {
  return loadCorpus(resolveCorpusRoot(hubClonePath));
}

function walk(rootDir: string, dir: string, out: CorpusEntry[]): void {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      walk(rootDir, full, out);
    } else if (entry.endsWith(".md")) {
      out.push({ path: relative(rootDir, full).split(sep).join("/"), absolutePath: full, size: stat.size, mtimeMs: stat.mtimeMs });
    }
  }
}
