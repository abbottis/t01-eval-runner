import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import { CalibrationConfig } from "../../contracts/index.ts";
import { formatIssues } from "../util/zod-issues.ts";

/** Kalibrier-Konfiguration (YAML) des Betreibers laden; Fehler mit allen Befunden. */
export function parseCalibrationConfig(yamlText: string): CalibrationConfig {
  const parsed = CalibrationConfig.safeParse(parse(yamlText));
  if (!parsed.success) throw new Error(`Kalibrier-Konfiguration ungültig:\n- ${formatIssues("Konfiguration", parsed.error).join("\n- ")}`);
  return parsed.data;
}

export async function loadCalibrationConfig(path: string): Promise<CalibrationConfig> {
  return parseCalibrationConfig(await readFile(path, "utf8"));
}
