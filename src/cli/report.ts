import { runReport } from "./report-run.ts";

/** Einstieg für `npm run report`; Ablauf und Optionen in report-run.ts. */
runReport(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    console.error((e as Error).message);
    process.exit(1);
  },
);
