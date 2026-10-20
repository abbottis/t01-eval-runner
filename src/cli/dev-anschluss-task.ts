/** Auftrag des Dev-Anschlusslaufs A.4. Eigenes Modul, damit Tests den Request ohne Lauf nachbauen können. */
export const DEV_ANSCHLUSS_TASK = {
  input: "3\n4\n5\n",
  expected: "12",
  system: "Du arbeitest in einem Arbeitsverzeichnis mit den Werkzeugen read, bash, edit und write. Arbeite knapp und genau.",
  prompt: "In zahlen.txt stehen Zahlen, eine pro Zeile. Berechne ihre Summe mit einem Shell-Befehl und schreibe nur die Zahl in summe.txt. Antworte danach in einem Satz.",
};
