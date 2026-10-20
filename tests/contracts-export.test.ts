import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { CONTRACTS, CONTRACTS_JSON_DIR, renderContract } from "../src/cli/export-contracts.ts";

describe("Exportierte JSON-Schemata", () => {
  it.each(Object.keys(CONTRACTS))("%s ist aktuell (sonst: npm run contracts:export)", async (name) => {
    const committed = await readFile(`${CONTRACTS_JSON_DIR}${name}.schema.json`, "utf8");
    expect(committed).toBe(renderContract(CONTRACTS[name as keyof typeof CONTRACTS]));
  });
});
