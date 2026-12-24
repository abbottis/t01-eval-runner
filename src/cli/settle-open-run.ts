import { access, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fetchKeyUsage, planKeyResidual, type SettlementPlan, settlementNote } from "../accounting/key-settlement.ts";
import { Ledger } from "../accounting/ledger.ts";
import { existingSettlements, settlementFile } from "../accounting/settlement-files.ts";
import { nanoToUsd } from "../accounting/money.ts";
import { backupStamp } from "../util/backup-stamp.ts";
import { readProviderKey } from "./read-provider-key.ts";
import { runnerState } from "./runner-state.ts";

/**
 * `npm run settle-open -- --run <laufordner> --key-file <pfad> --key-exclusive [--dry-run] [--base-url <url>]`
 *
 * Schlussabrechnung offener Requests eines Laufs über den Restverbrauch des Keys (v0.3.0, Konzept 1.6, 7.4 Punkt 6).
 * Liest nur `GET /key`, erzeugt keinen Modellaufruf und keine Kosten. Vor der Buchung wird das Kostenbuch nach
 * `ledger.sqlite.bak.YYYYMMDD-HHMMSS` gesichert; Nachweis in `settlement.json` im Laufordner.
 * Folgeabrechnung (v0.3.1): Bleiben danach weitere Requests offen (z. B. aus einer Verify-Fortsetzung im selben
 * Kostenbuch), bucht ein weiterer Aufruf nur den neuen Rest (Key-Verbrauch minus alle abgerechneten Requests,
 * frühere Key-Restbuchungen eingeschlossen) und schreibt `settlement-2.json`, `settlement-3.json` … mit eigener
 * Sicherung; frühere Nachweise bleiben unverändert.
 * `--dry-run` rechnet und zeigt, bucht aber nichts. Der Schlüssel wird nie ausgegeben.
 */

export { SETTLEMENT_FILE, settlementFile } from "../accounting/settlement-files.ts";

export interface SettleDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
  log?: (s: string) => void;
  err?: (s: string) => void;
}

const USAGE = "Aufruf: npm run settle-open -- --run <laufordner> --key-file <pfad> --key-exclusive [--dry-run] [--base-url <url>]";

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

function summary(plan: SettlementPlan) {
  return {
    experiment_id: plan.experiment_id,
    ok: plan.ok,
    reasons: plan.reasons,
    key_usage_usd: nanoToUsd(plan.key_usage_nano),
    settled_usd: nanoToUsd(plan.settled_nano),
    open_requests: plan.open_requests,
    open_reserved_usd: nanoToUsd(plan.open_reserved_nano),
    residual_usd: nanoToUsd(plan.residual_nano),
    allocations: plan.allocations.map((a) => ({ request_id: a.request_id, trial_id: a.trial_id, task_id: a.task_id, role: a.role, reserved_usd: nanoToUsd(a.reserved_nano), cost_usd: nanoToUsd(a.cost_nano) })),
  };
}

export async function runSettleOpen(argv: string[], deps: SettleDeps = {}): Promise<number> {
  const log = deps.log ?? ((s: string) => console.log(s));
  const err = deps.err ?? ((s: string) => console.error(s));
  const now = deps.now ?? Date.now;
  const { values } = parseArgs({
    args: argv,
    options: {
      run: { type: "string" },
      "key-file": { type: "string" },
      "key-exclusive": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      "base-url": { type: "string", default: "https://openrouter.ai/api/v1" },
    },
  });
  if (!values.run || !values["key-file"]) {
    err(USAGE);
    return 64;
  }
  const dir = resolve(values.run);
  const ledgerPath = join(dir, "ledger.sqlite");
  if (!(await exists(ledgerPath))) {
    err(`Kein Kostenbuch: ${ledgerPath}`);
    return 64;
  }
  // Folgeabrechnung (v0.3.1): frühere Nachweise bleiben, die nächste Nummer wird geschrieben
  const previous = await existingSettlements(dir);
  const index = previous.length + 1;
  const apiKey = await readProviderKey(resolve(values["key-file"]));
  const ledger = new Ledger(ledgerPath);
  try {
    const ids = ledger.listExperimentIds();
    if (ids.length !== 1) {
      err(`Kostenbuch enthält ${ids.length} Experimente; erwartet genau eines`);
      return 3;
    }
    const experimentId = ids[0]!;
    const key = await fetchKeyUsage(values["base-url"]!, apiKey, deps.fetchImpl);
    const t = now();
    const plan = planKeyResidual(experimentId, ledger.listRequests(experimentId), key, {
      now_ms: t,
      key_exclusive: values["key-exclusive"]!,
      last_activity_ms: ledger.lastActivityMs(experimentId),
    });
    const out = { settlement_index: index, previous_settlements: previous, ...summary(plan) };
    if (!plan.ok) {
      log(JSON.stringify({ ...out, booked: false }, null, 2));
      err(`keine Schlussabrechnung: ${plan.reasons.join("; ")}`);
      return 3;
    }
    if (values["dry-run"]) {
      log(JSON.stringify({ ...out, booked: false, dry_run: true }, null, 2));
      return 0;
    }
    const createdAt = new Date(t).toISOString();
    const backup = `${ledgerPath}.bak.${backupStamp(t)}`;
    if (await exists(backup)) {
      err(`Sicherung ${backup} existiert bereits`);
      return 3;
    }
    ledger.backupTo(backup);
    ledger.settleByKeyResidual(plan.allocations, { note: settlementNote(createdAt), now_ms: t });
    const runner = runnerState();
    const record = {
      settlement_version: 2,
      rule: "Konzept 1.6, 7.4 Punkt 6 (Schlussabrechnung über den Key-Verbrauch)",
      created_at: createdAt,
      runner,
      key_source: `${values["base-url"]}/key (data.usage)`,
      key_exclusive_confirmed: true,
      backup: backup.slice(dir.length + 1),
      last_activity_at: plan.last_activity_ms === null ? null : new Date(plan.last_activity_ms).toISOString(),
      ...out,
      booked: true,
    };
    const file = settlementFile(index);
    // flag wx: eine gleichzeitig entstandene Datei wird nie überschrieben
    await writeFile(join(dir, file), `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" });
    log(JSON.stringify({ ...out, booked: true, settlement: join(dir, file), backup }, null, 2));
    log(`Bericht des Laufs neu erzeugen: npm run report -- --run ${values.run}`);
    return 0;
  } finally {
    ledger.close();
  }
}
