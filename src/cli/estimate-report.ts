import { runEstimateReport } from "./estimate-report-run.ts";

/** Einstieg für `npm run estimate-report`; Ablauf und Optionen in estimate-report-run.ts. */
runEstimateReport(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    console.error((e as Error).message);
    process.exit(1);
  },
);
