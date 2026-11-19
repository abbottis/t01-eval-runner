import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { CalibrationConfig, CalibrationReference, CalibrationSet, GradeFile, HumanReview, JudgeInput, JudgeVote, N8nCases, N8nExecutionRun, Profile, SuiteLock, SuiteManifest } from "../../contracts/index.ts";

/** Erzeugt die JSON-Schemata in contracts/json/, damit die Suite ohne TypeScript validieren kann. */
export const CONTRACTS = {
  "suite-manifest.v1": SuiteManifest,
  "suite-lock.v1": SuiteLock,
  "profile.v1": Profile,
  "grade.v1": GradeFile,
  "judge-input.v1": JudgeInput,
  "judge-vote.v1": JudgeVote,
  "human-review.v1": HumanReview,
  "calibration-set.v1": CalibrationSet,
  "calibration-reference.v1": CalibrationReference,
  "calibration-config.v1": CalibrationConfig,
  "n8n-cases.v1": N8nCases,
  "n8n-execution-run.v1": N8nExecutionRun,
} as const;

export function renderContract(schema: z.ZodType): string {
  // Verfeinerungen (superRefine) sind in JSON Schema nicht abbildbar; maßgeblich bleibt der Runner.
  return `${JSON.stringify(z.toJSONSchema(schema, { unrepresentable: "any" }), null, 2)}\n`;
}

export const CONTRACTS_JSON_DIR = fileURLToPath(new URL("../../contracts/json/", import.meta.url));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await mkdir(CONTRACTS_JSON_DIR, { recursive: true });
  for (const [name, schema] of Object.entries(CONTRACTS)) {
    await writeFile(`${CONTRACTS_JSON_DIR}${name}.schema.json`, renderContract(schema));
  }
  console.log(`Schemata geschrieben nach ${CONTRACTS_JSON_DIR}`);
}
