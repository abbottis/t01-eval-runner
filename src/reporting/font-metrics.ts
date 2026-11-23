/**
 * Textbreiten aus der Berichtsschrift (TrueType: head, hhea, hmtx, cmap Format 4). Vega schätzt Text ohne Canvas
 * grob (0,8 × Schriftgröße je Zeichen); dann werden Beschriftungen zu früh gekürzt und Diagramme zu breit.
 * Mit den echten Vorschubbreiten stimmt das Layout mit dem PNG-Rendering überein. Unterschneidung bleibt
 * unberücksichtigt (wenige Prozent). Deterministisch, ohne Abhängigkeit.
 */

export interface GlyphWidths {
  unitsPerEm: number;
  /** Vorschubbreite je Unicode-Codepunkt in Font-Einheiten */
  advance: Map<number, number>;
  /** Breite des Ersatzglyphs (Glyph 0) für fehlende Zeichen */
  fallback: number;
}

export function parseGlyphWidths(buf: Buffer): GlyphWidths {
  const numTables = buf.readUInt16BE(4);
  const tables = new Map<string, number>();
  for (let i = 0; i < numTables; i++) {
    const rec = 12 + i * 16;
    tables.set(buf.toString("latin1", rec, rec + 4), buf.readUInt32BE(rec + 8));
  }
  const at = (tag: string) => {
    const off = tables.get(tag);
    if (off === undefined) throw new Error(`Schrift ohne Tabelle ${tag}`);
    return off;
  };
  const unitsPerEm = buf.readUInt16BE(at("head") + 18);
  const numberOfHMetrics = buf.readUInt16BE(at("hhea") + 34);
  const hmtx = at("hmtx");
  const glyphAdvance = (gid: number) => buf.readUInt16BE(hmtx + 4 * Math.min(gid, numberOfHMetrics - 1));

  // cmap: Unicode-BMP-Untertabelle im Format 4 (Plattform 3/1 oder 0/3)
  const cmap = at("cmap");
  const n = buf.readUInt16BE(cmap + 2);
  let sub = -1;
  for (let i = 0; i < n; i++) {
    const rec = cmap + 4 + i * 8;
    const platform = buf.readUInt16BE(rec);
    const encoding = buf.readUInt16BE(rec + 2);
    const off = cmap + buf.readUInt32BE(rec + 4);
    if (buf.readUInt16BE(off) === 4 && ((platform === 3 && encoding === 1) || (platform === 0 && encoding === 3))) sub = off;
  }
  if (sub < 0) throw new Error("Schrift ohne cmap Format 4");
  const segX2 = buf.readUInt16BE(sub + 6);
  const ends = sub + 14;
  const starts = ends + segX2 + 2;
  const deltas = starts + segX2;
  const ranges = deltas + segX2;
  const advance = new Map<number, number>();
  for (let s = 0; s < segX2; s += 2) {
    const end = buf.readUInt16BE(ends + s);
    const start = buf.readUInt16BE(starts + s);
    const delta = buf.readUInt16BE(deltas + s);
    const rangeOffset = buf.readUInt16BE(ranges + s);
    for (let c = start; c <= end && c !== 0xffff; c++) {
      let gid: number;
      if (rangeOffset === 0) gid = (c + delta) & 0xffff;
      else {
        const p = ranges + s + rangeOffset + 2 * (c - start);
        const g = buf.readUInt16BE(p);
        gid = g === 0 ? 0 : (g + delta) & 0xffff;
      }
      if (gid !== 0) advance.set(c, glyphAdvance(gid));
    }
  }
  return { unitsPerEm, advance, fallback: glyphAdvance(0) };
}

export function textWidth(m: GlyphWidths, text: string, fontSize: number): number {
  let units = 0;
  for (const ch of text) units += m.advance.get(ch.codePointAt(0)!) ?? m.fallback;
  return (units / m.unitsPerEm) * fontSize;
}

/** Fehlende Zeichen der Schrift in einem Text (für Tests: kein Ersatzglyph im Diagramm) */
export function missingGlyphs(m: GlyphWidths, text: string): string[] {
  return [...new Set([...text].filter((ch) => !/\s/.test(ch) && !m.advance.has(ch.codePointAt(0)!)))];
}
