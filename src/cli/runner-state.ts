import { execFileSync } from "node:child_process";

/** Version und Commit des Runners; ein veränderter Arbeitsstand wird als +dirty gekennzeichnet. */
export function runnerState(): { version: string; commit: string } {
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
  let commit = "unbekannt";
  try {
    commit = git("rev-parse", "HEAD");
    // Ein veränderter Arbeitsstand ist kein Commit-Stand und wird so gekennzeichnet (Konzept 12.3)
    if (git("status", "--porcelain", "--untracked-files=no")) commit += "+dirty";
  } catch {
    /* außerhalb eines Git-Checkouts bleibt der Stand unbekannt */
  }
  return { version: process.env.npm_package_version ?? "unbekannt", commit };
}
