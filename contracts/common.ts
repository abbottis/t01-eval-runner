import { z } from "zod";

/**
 * Hauptversion der Runner-Schnittstelle. Eine Suite deklariert, welche sie braucht (Konzept 12.3).
 * 2 (Runner v0.4.0) = 1 plus Ausführungsschritt je Prüfer (`graders[].execution`, Konzept 6.4). Runner bis v0.3.5
 * bieten nur 1 und lehnen eine Suite mit `runner_api: 2` beim Laden ab, also vor dem ersten kostenpflichtigen Aufruf.
 */
export const RUNNER_API_MAJOR = 2;
/** Schnittstellen, die dieser Runner bedient: Suiten für 1 laufen unverändert. */
export const RUNNER_API_SUPPORTED: readonly number[] = [1, 2];
/** Ab dieser Schnittstelle darf ein Prüfer einen Ausführungsschritt verlangen. */
export const RUNNER_API_EXECUTION = 2;

export const Sha256 = z.string().regex(/^[0-9a-f]{64}$/, "SHA-256 als 64 Hex-Zeichen (klein)");
export const GitCommit = z.string().regex(/^[0-9a-f]{40}$/, "vollständiger Git-Commit (40 Hex-Zeichen)");

/** Relativer Pfad innerhalb eines Pakets; kein Ausbruch nach oben, kein absoluter Pfad. */
export const RelPath = z
  .string()
  .min(1)
  .refine((p) => !p.startsWith("/") && !p.split("/").includes(".."), "relativer Pfad ohne '..'");

export const TaskId = z.string().regex(/^A[1-9][0-9]*$/, "Task-ID wie A1 … A7");

/** Stände, die nie als Release gelten dürfen (Abnahmetest 42). */
export const FLOATING_REFS = ["latest", "main", "master", "head", "HEAD"] as const;
