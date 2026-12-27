import { runGradeAborted } from "./grade-aborted-run.ts";

/** Einstieg für `npm run grade-aborted`; Ablauf und Optionen in grade-aborted-run.ts. */
runGradeAborted(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    console.error((e as Error).message);
    process.exit(1);
  },
);
