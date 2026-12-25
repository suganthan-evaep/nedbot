import fs from "node:fs/promises";
import path from "node:path";
import { ParserProcess } from "../sandbox/parser-process.ts";
import { readText } from "./text.ts";
import { DocumentError, IMAGE_EXTENSIONS, OLD_OFFICE_EXTENSIONS, PARSED_EXTENSIONS, type ExtractedDocument } from "./types.ts";
import type { ParseRequest } from "./worker.ts";

const MAX_DOCUMENT_BYTES = 50_000_000;
const MAX_TEXT_BYTES = 10_000_000;

/** Reads files into text. PDF, Word and Excel are parsed in a separate process, one at a time. */
export class Extractor extends ParserProcess<ParseRequest, ExtractedDocument> {
  constructor(timeoutMs?: number) {
    super(path.join(import.meta.dirname, "worker.ts"), timeoutMs);
  }

  /** Throws a DocumentError if the file can't be turned into text. File system errors pass through. */
  async extract(file: string): Promise<ExtractedDocument> {
    const extension = path.extname(file).toLowerCase();
    if (OLD_OFFICE_EXTENSIONS.has(extension)) {
      throw new DocumentError(`It is in the old ${extension} format. Save it as ${extension}x to make it readable.`);
    }
    if (IMAGE_EXTENSIONS.has(extension)) throw new DocumentError("It is a picture. Use read_image to look at it.");
    const parsed = PARSED_EXTENSIONS.has(extension);
    const limit = parsed ? MAX_DOCUMENT_BYTES : MAX_TEXT_BYTES;
    const { size } = await fs.stat(file);
    if (size > limit) throw new DocumentError(`It is too large (${size} bytes, limit ${limit}).`);

    const bytes = await fs.readFile(file);
    return parsed ? this.parse({ bytes, extension }) : readText(bytes, extension);
  }

  /** The same for a PDF that isn't a file here. */
  async extractPdf(bytes: Uint8Array): Promise<ExtractedDocument> {
    if (bytes.length > MAX_DOCUMENT_BYTES) throw new DocumentError(`It is too large (${bytes.length} bytes, limit ${MAX_DOCUMENT_BYTES}).`);
    return this.parse({ bytes, extension: ".pdf" });
  }
}
