import { runRecheckEvidence } from "./recheck-evidence-run.ts";

/** Einstieg für `npm run recheck-evidence`; Ablauf und Optionen in recheck-evidence-run.ts. */
runRecheckEvidence(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    console.error((e as Error).message);
    process.exit(1);
  },
);
