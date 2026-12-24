import { DocumentError, type ExtractedDocument, type Section } from "./types.ts";

/** Text kept per file, so one huge file can't fill the memory or the index. */
export const MAX_TEXT_CHARS = 5_000_000;

/** Joins sections into one text and records where each one starts. */
export class DocumentBuilder {
  private text = "";
  private sections: Section[] = [];
  private notes: string[] = [];

  add(section: Omit<Section, "start">, text: string): void {
    if (this.text) this.text += "\n\n";
    this.sections.push({ ...section, start: this.text.length });
    this.text += text;
  }

  note(text: string): void {
    this.notes.push(text);
  }

  build(kind: ExtractedDocument["kind"]): ExtractedDocument {
    let { text, sections } = this;
    if (text.length > MAX_TEXT_CHARS) {
      this.note(`Only the first ${MAX_TEXT_CHARS} of ${text.length} characters are included.`);
      text = text.slice(0, MAX_TEXT_CHARS);
      sections = sections.filter((s) => s.start < MAX_TEXT_CHARS);
    }
    return { kind, text, sections, notes: this.notes };
  }
}

/** Text files: UTF-8, UTF-16 with a byte order mark, or else the Western Windows encoding. */
function decode(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  if (bytes.subarray(0, 8192).includes(0)) throw new DocumentError("This looks like a binary file, not text.");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

export function readText(bytes: Uint8Array, extension: string): ExtractedDocument {
  const text = decode(bytes).replace(/\r\n?/g, "\n");
  const isTable = extension === ".csv" || extension === ".tsv";
  const doc = new DocumentBuilder();
  doc.add({ label: "", name: "", header: isTable ? text.split("\n", 1)[0] : undefined }, text);
  return doc.build("text");
}
