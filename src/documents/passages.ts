import type { ExtractedDocument } from "./types.ts";

const PASSAGE_CHARS = 1200;
/** Repeated at the start of the next passage, so a sentence across the cut can still be found. */
const OVERLAP_CHARS = 150;
const MAX_HEADER_CHARS = 300;

export interface Passage {
  /** Label of the section it is in, e.g. `page 4`. */
  label: string;
  /** Where it starts in the document's text. */
  start: number;
  text: string;
}

/** Cut a document into passages for the index. A passage never spans two pages, sheets or headings. */
export function* splitPassages({ text, sections }: ExtractedDocument): Generator<Passage> {
  for (const [i, section] of sections.entries()) {
    const sectionEnd = sections[i + 1]?.start ?? text.length;
    const header = section.header?.slice(0, MAX_HEADER_CHARS);

    let start = section.start;
    while (start < sectionEnd) {
      const end = cutPoint(text, start, Math.min(start + PASSAGE_CHARS, sectionEnd), sectionEnd);
      const body = text.slice(start, end).trim();
      if (body) yield { label: section.label, start, text: header && !body.includes(header) ? `${header}\n${body}` : body };
      if (end >= sectionEnd) break;
      // Table rows stand on their own, so they don't need the overlap.
      start = header ? end : Math.max(start + 1, wordStart(text, end - OVERLAP_CHARS, end));
    }
  }
}

/** The last line break in the second half of [start, end), else the last space, else `end`. */
export function cutPoint(text: string, start: number, end: number, limit: number): number {
  if (end >= limit) return limit;
  const half = start + Math.floor((end - start) / 2);
  for (const separator of ["\n", " "]) {
    const at = text.lastIndexOf(separator, end - 1);
    if (at >= half) return at + 1;
  }
  return end;
}

function wordStart(text: string, from: number, limit: number): number {
  const space = text.slice(from, limit).search(/\s/);
  return space < 0 ? from : from + space + 1;
}
