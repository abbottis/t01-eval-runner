import { z } from "zod";
import { FLOATING_REFS, GitCommit, Sha256 } from "./common.ts";

/**
 * Lockfile (Konzept 12.3): bindet den Runner an genau einen Suite-Stand.
 * Kein stilles `latest`: Release muss ein fester Name sein, Commit und Paketprüfsumme sind Pflicht.
 */
export const SuiteLock = z.object({
  lock_version: z.literal(1),
  suite_id: z.string().min(1),
  release: z
    .string()
    .min(1)
    .refine((r) => !(FLOATING_REFS as readonly string[]).includes(r), "Release darf kein beweglicher Stand sein"),
  commit: GitCommit,
  // SHA-256 über das Suitepaket, Verfahren siehe src/suite/package-hash.ts
  package_sha256: Sha256,
  source: z.string().min(1),
  locked_at: z.iso.datetime(),
});

export type SuiteLock = z.infer<typeof SuiteLock>;
