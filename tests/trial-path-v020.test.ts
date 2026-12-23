import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

/**
 * Nachweis „Trialpfad unverändert“ für Verify v0.3.0 auf Screens v0.2.0 (Tobias 2026-12-23, Frage 3; Konzept 9).
 * SHA-256 jeder Datei, die einen Trial ausführt, begrenzt, schätzt, abrechnet oder bewertet, Stand v0.2.0 (363e715).
 * Ändert sich eine dieser Dateien, ist der Trialpfad nicht mehr nachweislich gleich: dann `TRIAL_PATH_COMPATIBLE_RUNNERS`
 * in src/controller/verify.ts prüfen und diese Liste nur mit begründetem SPEC-Eintrag erneuern.
 * Nicht in der Liste, weil in v0.3.0 nur ergänzt: src/accounting/ledger.ts (Kostenquelle `key_residual`, Lesemethoden,
 * Sicherung, Schlussabrechnung), src/accounting/usage.ts (Typ `key_residual`), src/controller/screen.ts (Trial-ID als
 * Parameter; im Screen unverändert `<run_id>-<task>`, belegt durch tests/controller-screen.test.ts).
 */
const TRIAL_PATH_V020: Array<[string, string]> = [
  ["contracts/calibration.ts", "523e7fee8165468a31850ec9c853c12a1113900536037fb34a3540fcc4db8d7c"],
  ["contracts/common.ts", "bf66391daee85e125efe1fa33e155623a387e027f66e48eb56fb4e0acd974a08"],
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
  ["contracts/json/suite-manifest.v1.schema.json", "94f83a7376307c4c18454a153e5008a210f9ff4fc4e035ef946c45e8d0563939"],
  ["contracts/judge.ts", "acc20edc7e3a85ccda7afaa8913f7715688eeadde9ce4cb398951bc684bd12fe"],
  ["contracts/n8n-execution.ts", "e383ba6717889e86207e6a64062b00b885979453c0ab062be75b824714db776d"],
  ["contracts/pricing.ts", "87a7188c1b6bdb3201b9846b619f915a802c96e7bf1df028df83e8147c09a0e3"],
  ["contracts/profile.ts", "af28fa9d7655e72f85438c476ee651950d700c10cf02c429b964b02ec44f836b"],
  ["contracts/result.ts", "ff1768c411d2938adf5c32b722220ad4abb734ce734bfc158f24446597609544"],
  ["contracts/suite-lock.ts", "a4cf88b3be02f590acebf3d99f51a93ef9c747de14fa44663ce51bd8f4240ee2"],
  ["contracts/suite-manifest.ts", "db9a2fe8cdb9d47bb86a5c5c0d897aebd98201e80639413e450915aab18fc7b2"],
  ["src/accounting/generation-check.ts", "1f167f0e1229861d3ff0edd075269e4dc5130631a7ed9ca037a8fe4e8c6f90f5"],
  ["src/accounting/incremental-estimate.ts", "def8d49a2374c441ff957f3acb0b56354e8af563f3bda3dd059e24f61ee21eb7"],
  ["src/accounting/money.ts", "7c95510d16227f98e32d31ed0c7e1673dfd9e75a91e1ff53b9c6000c06513a7f"],
  ["src/accounting/reconcile.ts", "6e48986452a7e743c65e626df28fd7366b0a967c595467b8a81346ce2386992a"],
  ["src/accounting/tokenizer-calibration.ts", "7d9aedd9b84a4628f1f5082337e831c340cee23f248ac09a8bbae7a72072d42c"],
  ["src/accounting/tokenizer-factors.ts", "a978acd1f7076c63179808ee5d5a9ef87f456c2558fa2a4b2c42a53ac463ac7c"],
  ["src/accounting/tokenizer.ts", "e0ab2fb01eadec07f2bf82bd188d90eede8dc3d94293c5223a701722ceef6862"],
  ["src/budget/preflight.ts", "235d012c78e9b74fcb80bc06ab93203b2c949b251234fb4c80dc1a023250e8e1"],
  ["src/controller/judge-panel.ts", "8f1ec253d3327171f286f61d3ce3f71eb00254a700f3fb6ea5b92d9c75b66d26"],
  ["src/grading/aggregate.ts", "618509cc0f3e80e2ea8c8b1d78381df12ea499a94f2a9c54d9c8546630b4d5c1"],
  ["src/grading/docker-runner.ts", "efae4dca3c09ea52da1d6b9a9d24051fae79162a2ec444b28bde6ce531d753ef"],
  ["src/grading/judge.ts", "a566a98cf80ce14a5d8a3bc994c8786f4380be1a565c5eb129893c641aa30c42"],
  ["src/grading/score.ts", "842cff6fc4c4dbf0cd4cfabb9af40867dd2803b41e44c3196ecf2ecd0348da0e"],
  ["src/grading/suite-grader.ts", "0d98bcfc3b8d95eefa0e4f064d05d1d5044acf2fc031e89f36804ba122993b40"],
  ["src/n8n/adapter.ts", "fe2a74b58eb2fcb9fcbdd6bcebc450b81c328ea0b4a25c49d79c39f739362569"],
  ["src/n8n/execution.ts", "a05acad7d1a9d1a1146755e9430017410653de87eb91a5b567304b2298e39bbf"],
  ["src/n8n/pi-n8n-adapter.ts", "7d547cb16a69e399f60708be27d8c692f51ad4b21841d8504450fdf1884ec75b"],
  ["src/n8n/validator.ts", "89dcc9fc12fa5631b1d36eef83782d265e4bcaec8b347f8a3900aa3685fb61c2"],
  ["src/n8n/workflow-check.ts", "3edaa6a06200bbd984be3a713e8bbd98ce7b48c44ab924acc79c5ab733a15c7e"],
  ["src/pi/adapter.ts", "2c71bea507e72ebec392b17de15346cbce75b3f4d7e5f5dbcae3ef8c1dda8089"],
  ["src/pi/trial-session.ts", "c4a743ce066030ee756cd33b311be1e1b95c5f9096178b50eae74043f866f3e4"],
  ["src/profile/load.ts", "6775d5a446a7a3d31433e9fe82b2c817a6c34ac6747cc0d729bc666ec18078aa"],
  ["src/provider/judge-routes.ts", "4c4079c5b4e2465002e3baf7e07df3e92d643d3a77b15290a02627b211eebe17"],
  ["src/provider/openrouter-key.ts", "6709eb5e8f96e15bd81f7f7416d5ff83d719ac2a6b9caae0452aafc02cc74aad"],
  ["src/provider/openrouter-models.ts", "b7a0775b47470097dcf601333ed44cef100323094dfe3906603503d6cd2295f1"],
  ["src/proxy/params.ts", "4261780a6f6d8754ec5f4932dbc57bec53ead0cb54af9be5a5db199953739b6a"],
  ["src/proxy/server.ts", "872e5f6d0b712c874c98099289e9c666e7cc26d0cf229b3f31bddb359db783fe"],
  ["src/sandbox/docker.ts", "b17dc74f4e15d789152c7d8cbf51ade3559caffb794a8ce70925cfd38ef635bd"],
  ["src/sandbox/executor.ts", "501078074ed400e0fadbd17eee8d00d058b7c920d5041a4b2f2c55705385d43a"],
  ["src/sandbox/grader-images.ts", "df764d076e4b20d144efbaf36b9b8101e51f1c0960009b1e0624f2e7dc6d58d8"],
  ["src/sandbox/images.ts", "4324e5cff2d7981a5f17576c268d0b7d28125b442d668ecce82ee9882981028e"],
  ["src/sandbox/trial-sandbox.ts", "805b618aecec27779c846de8145be0423739fab16520cff1b43f890400756af1"],
  ["src/suite/load.ts", "f5c2ac54e382d7219c402b3c942ee8e99f85d71c8a6a7a5080d31fa0b55a6b75"],
  ["src/suite/package-hash.ts", "85cc0060c41e13de5d4c0f777d4cbd1f5ddc87bcba2ca9543ac98cdb5a59d8e0"],];

describe("Trialpfad seit v0.2.0 unverändert (Verify v0.3.0)", () => {
  it.each(TRIAL_PATH_V020)("%s", async (file, sha) => {
    // Zeilenenden normalisieren nicht: der Hash gilt für die Datei, wie git sie auscheckt
    expect(createHash("sha256").update(await readFile(file)).digest("hex")).toBe(sha);
  });
});
