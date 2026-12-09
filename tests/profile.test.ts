import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { parseProfile, PROVISIONAL_TOKENIZER_FACTOR } from "../src/profile/load.ts";

const EXAMPLE = new URL("../config/candidate-example.yaml", import.meta.url);

const profileFrom = async (edit: (p: Record<string, any>) => void) => parseProfile(await exampleWith(edit));

async function exampleWith(edit: (p: Record<string, any>) => void): Promise<string> {
  const p = parse(await readFile(EXAMPLE, "utf8"));
  edit(p);
  return stringify(p);
}

describe("Profil", () => {
  it("Beispielprofil ist gültig und nutzt den vorläufigen Tokenizerfaktor", async () => {
    const r = parseProfile(await readFile(EXAMPLE, "utf8"));
    expect(r.profile.budget.max_total).toBe(9);
    expect(r.tokenizerFactor).toBe(PROVISIONAL_TOKENIZER_FACTOR);
    expect(r.tokenizerFactorProvisional).toBe(true);
  });

  it("übernimmt einen kalibrierten Faktor", async () => {
    const r = parseProfile(await exampleWith((p) => (p.model.tokenizer_factor = 1.3)));
    expect(r.tokenizerFactor).toBe(1.3);
    expect(r.tokenizerFactorProvisional).toBe(false);
  });

  it("lehnt einen kalibrierten Faktor unter 1,25 ab", async () => {
    await expect(profileFrom((p) => (p.model.tokenizer_factor = 1.1))).rejects.toThrow(/tokenizer_factor/);
  });

  it("Aufschlag je Request fehlt → 0 (Verhalten bis v0.1.1)", async () => {
    const r = parseProfile(await readFile(EXAMPLE, "utf8"));
    expect(r.profile.model.tokenizer_offset).toBe(0);
    expect(r.tokenizerOffset).toBe(0);
  });

  it("übernimmt einen Aufschlag je Request (v0.1.2)", async () => {
    const r = await profileFrom((p) => {
      p.model.tokenizer_factor = 1.25;
      p.model.tokenizer_offset = 1000;
    });
    expect(r.tokenizerOffset).toBe(1000);
    expect(r.tokenizerFactor).toBe(1.25);
  });

  it("lehnt negative oder gebrochene Aufschläge ab", async () => {
    await expect(profileFrom((p) => (p.model.tokenizer_offset = -1))).rejects.toThrow(/tokenizer_offset/);
    await expect(profileFrom((p) => (p.model.tokenizer_offset = 10.5))).rejects.toThrow(/tokenizer_offset/);
  });

  it("Mindest-Output je Request fehlt → 0, gesetzt wird übernommen, ungültig abgelehnt (v0.1.4)", async () => {
    const r = parseProfile(await readFile(EXAMPLE, "utf8"));
    expect(r.profile.model.output_reserve_tokens).toBe(0);
    expect(r.outputReserveTokens).toBe(0);
    expect((await profileFrom((p) => (p.model.output_reserve_tokens = 36000))).outputReserveTokens).toBe(36000);
    await expect(profileFrom((p) => (p.model.output_reserve_tokens = -1))).rejects.toThrow(/output_reserve_tokens/);
    await expect(profileFrom((p) => (p.model.output_reserve_tokens = 10.5))).rejects.toThrow(/output_reserve_tokens/);
  });

  it("lehnt Teilbudgets über dem Höchstwert ab", async () => {
    await expect(profileFrom((p) => (p.budget.candidate_max = 7))).rejects.toThrow(
      /Teilbudgets \(9.50\) überschreiten max_total \(9.00\)/,
    );
  });

  it("lehnt Parallelität ab", async () => {
    await expect(profileFrom((p) => (p.experiment.concurrency = 2))).rejects.toThrow(/concurrency/);
  });

  it("lehnt andere Judge-Gewichte als 1:1 ab", async () => {
    await expect(profileFrom((p) => (p.evaluation.weights = [1, 0]))).rejects.toThrow(/weights/);
  });

  it("lehnt einen Schlüssel statt eines Variablennamens ab", async () => {
    await expect(profileFrom((p) => (p.provider.api_key_env = "sk-or-v1-abc"))).rejects.toThrow(
      /api_key_env/,
    );
  });

  it("lehnt einen anderen Provider als OpenRouter ab (v0.1)", async () => {
    await expect(profileFrom((p) => (p.provider.adapter = "openai"))).rejects.toThrow(/adapter/);
  });
});
