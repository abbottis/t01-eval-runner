import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

/**
 * Nachweis „Trialpfad unverändert“ ab v0.4.0 (Konzept 9; SPEC 16p). v0.4.0 ändert die Testbedingungen absichtlich
 * (Limits im Rahmenprompt und als Standzeile, Bewertung am Limit, Ausführungsschritt ohne Suite, Konzept 1.7). Die
 * Liste aus v0.2.0 (tests/trial-path-v020.test.ts bis v0.3.5) gilt deshalb nicht weiter; Screens von v0.2.0 bis v0.3.5
 * sind mit diesem Stand nicht fortsetzbar.
 * SHA-256 jeder Datei, die einen Trial ausführt, begrenzt, schätzt, abrechnet oder bewertet, Stand v0.4.0.
 * Ändert sich eine dieser Dateien, ist der Trialpfad nicht mehr nachweislich gleich: dann `TRIAL_PATH_COMPATIBLE_RUNNERS`
 * in src/controller/verify.ts prüfen und diese Liste nur mit begründetem SPEC-Eintrag erneuern.
 * Gegenüber der Liste aus v0.2.0 zusätzlich enthalten: src/accounting/ledger.ts, src/accounting/usage.ts,
 * src/controller/screen.ts, src/controller/limit-stop.ts, src/grading/artifact-guard.ts, src/pi/limit-notice.ts.
 * Nicht enthalten sind Berichtserzeugung (src/reporting), Verify-Startregeln und die Befehle in src/cli.
 */
const TRIAL_PATH_V040: Array<[string, string]> = [
  ["contracts/calibration.ts", "523e7fee8165468a31850ec9c853c12a1113900536037fb34a3540fcc4db8d7c"],
  ["contracts/common.ts", "0ac376fd49581bad27ad837cd22de25efff5d466eb67e038d8999eb42ecbbbb0"],
  ["contracts/grade.ts", "db7afcc117bf0f41b82b78bb32bf0d84ec2ba564aee8cacde50e778d234299fd"],
  ["contracts/index.ts", "4be256c2683a2a45ae37bc9be08bc105ce8f2fa45cb347347c834279bbf07f41"],
  ["contracts/json/calibration-config.v1.schema.json", "31356ffed49c9f8925a8bfabc03006d59b3db03b3c34bb20f65de52665b9b6ec"],
  ["contracts/json/calibration-reference.v1.schema.json", "2cb4024139e130040baa90c75e29a485173119a065594bc519e3cfba4960ec5a"],
  ["contracts/json/calibration-set.v1.schema.json", "d9e79eab4bc883f9cbfe01b626a0132bac9644bc860c72a3646b9091ffc548e0"],
  ["contracts/json/grade.v1.schema.json", "bcae19b9165d2726ce8b959f85ac0a0467c162290f389e60914d7aef34e322c1"],
  ["contracts/json/human-review.v1.schema.json", "d0bb043460c21e573f7780fc35f4e0dbfbf483731517ff663097efd8eda0e1f3"],
  ["contracts/json/judge-input.v1.schema.json", "d96521debfa9999ce9050aa16ccf3c2d3dcfe4e7b2cf59ae5d7b23c08c97a4ca"],
  ["contracts/json/judge-vote.v1.schema.json", "23a6285a2077ce37ff7562915262fc8ec1bcc2a6663a649827083eda10709b61"],
  ["contracts/json/n8n-cases.v1.schema.json", "e39a80f53b510a68a0b48707f804f9e2d6fe9a620d386cf0e198522a7971b9f0"],
  ["contracts/json/n8n-execution-run.v1.schema.json", "737893b15e59662f21f0f29c32aeafd639037d4875d681388c86f47fc4ac7f99"],
  ["contracts/json/profile.v1.schema.json", "f8bea06cf7574c2c357a7f0772dc060dc6aa04a5f3464f4ab21fab5114dd62e3"],
  ["contracts/json/suite-lock.v1.schema.json", "ac65c7b702aff9fc4997b81ce8eabb3a2395168172c8010adc8cce37dedbe97a"],
  ["contracts/json/suite-manifest.v1.schema.json", "e1778cf90fd65009444197b20b9b3108d4ba176d80ef75bec3faa525f2ccf20d"],
  ["contracts/judge.ts", "acc20edc7e3a85ccda7afaa8913f7715688eeadde9ce4cb398951bc684bd12fe"],
  ["contracts/n8n-execution.ts", "e383ba6717889e86207e6a64062b00b885979453c0ab062be75b824714db776d"],
  ["contracts/pricing.ts", "0770786e07d1208a014f8de0b653fbbf1ba777235e59a0599b9d7eb2b1c84db6"],
  ["contracts/profile.ts", "af28fa9d7655e72f85438c476ee651950d700c10cf02c429b964b02ec44f836b"],
  ["contracts/result.ts", "ff1768c411d2938adf5c32b722220ad4abb734ce734bfc158f24446597609544"],
  ["contracts/suite-lock.ts", "a4cf88b3be02f590acebf3d99f51a93ef9c747de14fa44663ce51bd8f4240ee2"],
  ["contracts/suite-manifest.ts", "b82c5e966be2b945f8b12398b563cbc912d70921e6ff150147a23495fe222c6b"],
  ["src/accounting/generation-check.ts", "1f167f0e1229861d3ff0edd075269e4dc5130631a7ed9ca037a8fe4e8c6f90f5"],
  ["src/accounting/incremental-estimate.ts", "def8d49a2374c441ff957f3acb0b56354e8af563f3bda3dd059e24f61ee21eb7"],
  ["src/accounting/ledger.ts", "141530ea44a47005761d0fad331966138d98b3a4c8a1dc8d1e77ec503509a67e"],
  ["src/accounting/money.ts", "7c95510d16227f98e32d31ed0c7e1673dfd9e75a91e1ff53b9c6000c06513a7f"],
  ["src/accounting/reconcile.ts", "6e48986452a7e743c65e626df28fd7366b0a967c595467b8a81346ce2386992a"],
  ["src/accounting/tokenizer-calibration.ts", "7d9aedd9b84a4628f1f5082337e831c340cee23f248ac09a8bbae7a72072d42c"],
  ["src/accounting/tokenizer-factors.ts", "a978acd1f7076c63179808ee5d5a9ef87f456c2558fa2a4b2c42a53ac463ac7c"],
  ["src/accounting/tokenizer.ts", "e0ab2fb01eadec07f2bf82bd188d90eede8dc3d94293c5223a701722ceef6862"],
  ["src/accounting/usage.ts", "81632cb07677c01c242d7da94e918994259dcd795d524cad80d72a4290298be7"],
  ["src/budget/preflight.ts", "235d012c78e9b74fcb80bc06ab93203b2c949b251234fb4c80dc1a023250e8e1"],
  ["src/controller/judge-panel.ts", "8f1ec253d3327171f286f61d3ce3f71eb00254a700f3fb6ea5b92d9c75b66d26"],
  ["src/controller/limit-stop.ts", "9a3bfae6c6d933bece1f7e26db0c6d57314d1e6032209b484c53da19f2172c9c"],
  ["src/controller/screen.ts", "eaa6b96662e8c4b7bb91e21b7f1e534206a51ee3e44cbd4e61a025fc2259b2e7"],
  ["src/grading/aggregate.ts", "618509cc0f3e80e2ea8c8b1d78381df12ea499a94f2a9c54d9c8546630b4d5c1"],
  ["src/grading/artifact-guard.ts", "02844afcc8b57ad24c88fed4991a735f158db0c35c64a754a08f736c0365b630"],
  ["src/grading/docker-runner.ts", "2e8bc5133cee3da9fde0e6b39cb5e23ad7b02275326bc0636c74f8c462f7e87a"],
  ["src/grading/judge.ts", "a566a98cf80ce14a5d8a3bc994c8786f4380be1a565c5eb129893c641aa30c42"],
  ["src/grading/score.ts", "842cff6fc4c4dbf0cd4cfabb9af40867dd2803b41e44c3196ecf2ecd0348da0e"],
  ["src/grading/suite-grader.ts", "b112d8e1ea73a07863c9a6626f424f3d4658bccff5a757a5c2c40fc5c8dd2b12"],
  ["src/n8n/adapter.ts", "fa1723756a7378481a1134d872767106d0b5a0c81a2d7e21828fd500ed219ebe"],
  ["src/n8n/execution.ts", "a05acad7d1a9d1a1146755e9430017410653de87eb91a5b567304b2298e39bbf"],
  ["src/n8n/pi-n8n-adapter.ts", "94baffff6348e5ab4e08ed5f97c51950ce1d79a9ce941309d7a12f5ecb26d2f3"],
  ["src/n8n/validator.ts", "89dcc9fc12fa5631b1d36eef83782d265e4bcaec8b347f8a3900aa3685fb61c2"],
  ["src/n8n/workflow-check.ts", "3edaa6a06200bbd984be3a713e8bbd98ce7b48c44ab924acc79c5ab733a15c7e"],
  ["src/pi/adapter.ts", "280ac9cb95aa3fcfd2677d1ff1b6739e8f926b9c2169d3bf6a4079d2a90de3e1"],
  ["src/pi/limit-notice.ts", "a2ba69abad287cb3b46ff076b92997efcc91d5cb226058ff83e547290ac01283"],
  ["src/pi/trial-session.ts", "ecf280f684ce63078c7fc57d455e8b7b86be2f848c4c5783f3d20bb47b3916bf"],
  ["src/profile/load.ts", "6775d5a446a7a3d31433e9fe82b2c817a6c34ac6747cc0d729bc666ec18078aa"],
  ["src/provider/judge-routes.ts", "4c4079c5b4e2465002e3baf7e07df3e92d643d3a77b15290a02627b211eebe17"],
  ["src/provider/openrouter-key.ts", "6709eb5e8f96e15bd81f7f7416d5ff83d719ac2a6b9caae0452aafc02cc74aad"],
  ["src/provider/openrouter-models.ts", "b7a0775b47470097dcf601333ed44cef100323094dfe3906603503d6cd2295f1"],
  ["src/proxy/params.ts", "4261780a6f6d8754ec5f4932dbc57bec53ead0cb54af9be5a5db199953739b6a"],
  ["src/proxy/server.ts", "964823e98a9f2a4c6e3afebc4ea92a3b6fc2d95fe033beaf5684c32ce34bf6c6"],
  ["src/sandbox/docker.ts", "b17dc74f4e15d789152c7d8cbf51ade3559caffb794a8ce70925cfd38ef635bd"],
  ["src/sandbox/executor.ts", "501078074ed400e0fadbd17eee8d00d058b7c920d5041a4b2f2c55705385d43a"],
  ["src/sandbox/grader-images.ts", "c95c6dd764329f0794598f468792a743c1d8cff6a44101fd1aa1e64e68ae99b8"],
  ["src/sandbox/images.ts", "4324e5cff2d7981a5f17576c268d0b7d28125b442d668ecce82ee9882981028e"],
  ["src/sandbox/trial-sandbox.ts", "805b618aecec27779c846de8145be0423739fab16520cff1b43f890400756af1"],
  ["src/suite/load.ts", "5da9bd087f6b5ac9d40ac09d919020c022b73705dc64ca2d179bf5b67364b471"],
];

describe("Trialpfad seit v0.4.0 unverändert", () => {
  it.each(TRIAL_PATH_V040)("%s", async (file, sha) => {
    // Zeilenenden normalisieren nicht: der Hash gilt für die Datei, wie git sie auscheckt
    expect(createHash("sha256").update(await readFile(file)).digest("hex")).toBe(sha);
  });
});
