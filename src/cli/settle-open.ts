import { runSettleOpen } from "./settle-open-run.ts";

/** Einstieg für `npm run settle-open`; Ablauf und Optionen in settle-open-run.ts. */
runSettleOpen(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    console.error((e as Error).message);
    process.exit(1);
  },
);
