/** Zeitstempel für Sicherungen nach Projektregel `*.bak.YYYYMMDD-HHMMSS` (Ortszeit des Rechners). */
export function backupStamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
