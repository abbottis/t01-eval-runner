import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import { Profile } from "../../contracts/index.ts";
import { formatIssues } from "../util/zod-issues.ts";

/** Vorläufiger Tokenizerfaktor bis zur Kalibrierung (Konzept 7.4). */
export const PROVISIONAL_TOKENIZER_FACTOR = 1.5;

export class ProfileError extends Error {
  constructor(readonly issues: string[]) {
    super(`Profil ungültig:\n- ${issues.join("\n- ")}`);
    this.name = "ProfileError";
  }
}

export interface ResolvedProfile {
  profile: Profile;
  tokenizerFactor: number;
  /** Fester Aufschlag in Token je Request (Profil `model.tokenizer_offset`, Standard 0). */
  tokenizerOffset: number;
  /** Mindest-Output je Kandidatenrequest für die Reservierung (Profil `model.output_reserve_tokens`, Standard 0). */
  outputReserveTokens: number;
  /** true, solange kein kalibrierter Faktor gesetzt ist; der Bericht weist das aus. */
  tokenizerFactorProvisional: boolean;
}

export function parseProfile(yamlText: string): ResolvedProfile {
  const parsed = Profile.safeParse(parse(yamlText));
  if (!parsed.success) throw new ProfileError(formatIssues("Profil", parsed.error));
  const profile = parsed.data;
  const calibrated = profile.model.tokenizer_factor;
  return {
    profile,
    tokenizerFactor: calibrated ?? PROVISIONAL_TOKENIZER_FACTOR,
    tokenizerOffset: profile.model.tokenizer_offset,
    outputReserveTokens: profile.model.output_reserve_tokens,
    tokenizerFactorProvisional: calibrated === null,
  };
}

export async function loadProfile(path: string): Promise<ResolvedProfile> {
  return parseProfile(await readFile(path, "utf8"));
}
