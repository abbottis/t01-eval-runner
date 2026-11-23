/**
 * Pflichtprüfungen der Ausgabe (Konzept 11.4, Abnahmetest 32): SVG und HTML ohne Skripte, ohne `foreignObject`
 * und ohne externe Netzressourcen. Erlaubt sind nur `data:`-URIs und Verweise innerhalb des Dokuments (`#id`).
 * Namensraumangaben (`xmlns`) sind keine Abrufe. Rein textuell und deterministisch.
 */

export interface OfflineCheck {
  ok: boolean;
  problems: string[];
}

const FORBIDDEN_ELEMENTS = ["script", "foreignObject", "iframe", "object", "embed", "link", "base", "meta http-equiv", "video", "audio", "source", "track", "frame"];

export function checkOffline(doc: string, kind: "svg" | "html"): OfflineCheck {
  const problems: string[] = [];
  for (const el of FORBIDDEN_ELEMENTS) {
    if (new RegExp(`<${el.replace(" ", "\\s+")}[\\s>/]`, "i").test(doc)) problems.push(`Element <${el}>`);
  }
  // Ereignisattribute (onload, onclick …) führen Skript aus
  const handler = doc.match(/\son[a-z]+\s*=/i);
  if (handler) problems.push(`Ereignisattribut ${handler[0].trim()}`);
  if (/javascript:/i.test(doc)) problems.push("javascript:-URI");
  // Verweisattribute: nur data: oder #fragment
  for (const m of doc.matchAll(/\s(?:href|xlink:href|src|srcset|poster|action|formaction|background)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    const v = (m[2] ?? m[3] ?? m[4] ?? "").trim();
    if (!(v.startsWith("#") || v.startsWith("data:"))) problems.push(`Verweis ${v.slice(0, 80)}`);
  }
  // CSS: url(...) nur data: oder #, kein @import
  for (const m of doc.matchAll(/url\(\s*(['"]?)([^'")]*)\1\s*\)/gi)) {
    const v = m[2]!.trim();
    if (!(v.startsWith("#") || v.startsWith("data:"))) problems.push(`CSS-Verweis ${v.slice(0, 80)}`);
  }
  if (/@import/i.test(doc)) problems.push("CSS @import");
  // Übrige absolute Netzadressen außerhalb von Namensraumangaben (z. B. in Stilen oder Attributen)
  const withoutNs = doc.replace(/\sxmlns(?::[a-z]+)?\s*=\s*"[^"]*"/gi, "");
  const net = withoutNs.match(/(?:https?:|ftp:|wss?:)?\/\/[a-z0-9.-]+\.[a-z]{2,}[^\s"'<>)]*/gi)?.filter((u) => !/^\/\/\s/.test(u)) ?? [];
  // Klartext im Bericht (z. B. eine zitierte Adresse) ist kein Abruf; geprüft werden nur Attribut- und Stilwerte
  for (const u of net) if (isInAttributeOrStyle(withoutNs, u)) problems.push(`Netzadresse ${u.slice(0, 80)}`);
  if (kind === "svg" && !/^<svg[^>]*\sviewBox="[^"]+"/.test(doc.trimStart())) problems.push("SVG ohne viewBox");
  if (kind === "svg" && !/<title>[^<]+<\/title>/.test(doc)) problems.push("SVG ohne Titel");
  if (kind === "svg" && !/<desc>[^<]+<\/desc>/.test(doc)) problems.push("SVG ohne Beschreibung");
  return { ok: problems.length === 0, problems: [...new Set(problems)] };
}

function isInAttributeOrStyle(doc: string, needle: string): boolean {
  let from = 0;
  for (;;) {
    const i = doc.indexOf(needle, from);
    if (i < 0) return false;
    const before = doc.slice(Math.max(0, doc.lastIndexOf("<", i)), i);
    const inTag = before.startsWith("<") && !before.includes(">");
    const styleOpen = doc.lastIndexOf("<style", i);
    const inStyle = styleOpen >= 0 && doc.indexOf("</style>", styleOpen) > i;
    if (inTag || inStyle) return true;
    from = i + needle.length;
  }
}

/** Eingebettete Schrift im HTML: jede @font-face-Regel lädt aus einer data:-URI (Abnahmetest 32) */
export function checkEmbeddedFont(html: string, family: string): OfflineCheck {
  const faces = [...html.matchAll(/@font-face\s*\{([^}]*)\}/gi)].map((m) => m[1]!);
  const problems: string[] = [];
  const own = faces.filter((f) => f.includes(`"${family}"`));
  if (!own.length) problems.push(`keine @font-face-Regel für ${family}`);
  for (const f of own) if (!/src:\s*url\(data:font\/ttf;base64,[A-Za-z0-9+/=]+\)/.test(f)) problems.push("Schrift nicht als data:-URI eingebettet");
  return { ok: problems.length === 0, problems };
}

/** Relative Bildverweise im Markdown (`![…](charts/x.png)`); fehlende Dateien meldet der Aufrufer */
export function markdownImages(md: string): string[] {
  return [...md.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)].map((m) => m[1]!);
}
