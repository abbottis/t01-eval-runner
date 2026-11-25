import { runTokenizerFactors } from "./tokenizer-factors-run.ts";

/** Einstieg für `npm run tokenizer-factors`; Ablauf und Optionen in tokenizer-factors-run.ts. */
runTokenizerFactors(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    console.error((e as Error).message);
    process.exit(1);
  },
);
