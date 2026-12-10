/**
 * Échéance interne du rappel proactif (UserPromptSubmit).
 *
 * 15/11/2026 : 159 annulations du hook relevées dans les transcripts du poste
 * pro, entre 15,4 et 24,6 s pour un plafond de 15 s. Le contrat « le rappel
 * ne bloque jamais la session » reposait sur un travail fini à temps ; quand
 * il ne l'était pas, c'est le harnais qui tuait le processus, et
 * l'utilisateur voyait une ligne rouge. Le rappel s'arrête donc lui-même,
 * avant le harnais.
 *
 * 18/11/2026 (0.1.17) : le travail est passé dans un processus enfant, pour
 * que le minuteur ne partage pas le fil qui calcule.
 *
 * 10/12/2026 : l'enfant tenait l'échéance mais la dépassait une fois sur
 * cinq (632 abandons en trois semaines), parce qu'il rechargeait tout à
 * chaque prompt. Le travail vit désormais dans un serveur résident
 * (recallServer.ts) et le hook ne fait que lui parler. Deux changements ici :
 *  - l'échéance se compte depuis le DÉMARRAGE du processus du hook, plus
 *    depuis le moment où son minuteur existe. Sous charge, node mettait
 *    jusqu'à 8 s à démarrer avant d'armer le sien : sept abandons écrits plus
 *    de 14 s après le prompt, à une seconde de la ligne rouge ;
 *  - chaque abandon dit sa cause et sa session, sans quoi 136 des 632
 *    abandons n'ont pu être rattachés à aucun prompt.
 */

import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";

export const RECALL_DEADLINE_MS = 8000;

/** What is left of `deadlineMs` once the process has lived `uptimeMs`. */
export function remainingBudgetMs(deadlineMs: number, uptimeMs: number): number {
  return Math.max(0, deadlineMs - uptimeMs);
}

export function recallTimeoutLogPath(pluginDataDir: string): string {
  return join(pluginDataDir, "recall-timeouts.log");
}

export interface RecallTimeoutDetail {
  reason: string;
  sessionId?: string | undefined;
}

/** Un repli silencieux sans trace est une panne qu'on ne mesure plus :
 *  chaque abandon laisse une ligne datée. Le début de la ligne ne change
 *  pas, les relevés existants la lisent encore. */
export function recordRecallTimeout(pluginDataDir: string, ms: number, detail?: RecallTimeoutDetail, now: Date = new Date()): void {
  try {
    if (!existsSync(pluginDataDir)) return;
    const why = detail ? ` (${detail.reason}${detail.sessionId ? `, session ${detail.sessionId}` : ""})` : "";
    appendFileSync(recallTimeoutLogPath(pluginDataDir), `${now.toISOString()} rappel abandonné après ${ms} ms${why}\n`, "utf8");
  } catch {
    // La trace est un bonus : elle ne doit jamais faire échouer le hook.
  }
}
