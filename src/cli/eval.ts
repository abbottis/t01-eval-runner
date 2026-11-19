import { runEval } from "./eval-run.ts";

/** Einstieg für `npm run eval`; Ablauf und Optionen in eval-run.ts. */
runEval(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    console.error((e as Error).message);
    process.exit(1);
  },
);
