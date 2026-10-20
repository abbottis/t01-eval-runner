import { z } from "zod";

/** Hauptversion der Runner-Schnittstelle. Eine Suite deklariert, welche sie braucht (Konzept 12.3). */
export const RUNNER_API_MAJOR = 1;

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
