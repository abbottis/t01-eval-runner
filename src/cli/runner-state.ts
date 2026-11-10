import { execFileSync } from "node:child_process";

/** Commit eines Git-Checkouts; ein veränderter Arbeitsstand wird als +dirty gekennzeichnet, außerhalb von Git „unbekannt“. */
export function gitCommit(cwd?: string): string {
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", cwd, stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    const commit = git("rev-parse", "HEAD");
    // Ein veränderter Arbeitsstand ist kein Commit-Stand und wird so gekennzeichnet (Konzept 12.3)
    return git("status", "--porcelain", "--untracked-files=no") ? `${commit}+dirty` : commit;
  } catch {
    return "unbekannt";
  }
}

/** Version und Commit des Runners. */
export function runnerState(): { version: string; commit: string } {
  return { version: process.env.npm_package_version ?? "unbekannt", commit: gitCommit() };
}
