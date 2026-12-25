/**
 * Turns PDF, Word and Excel files into text. Runs only in the separate process (worker.ts),
 * because these files can come from anyone and the parsers are large.
 */
import mammoth from "mammoth";
import readExcelFile from "read-excel-file/node";
import { extractFormFields, extractText, getDocumentProxy } from "unpdf";
import { DocumentBuilder } from "./text.ts";
import { DocumentError, type ExtractedDocument } from "./types.ts";

/** A .docx or .xlsx is a zip. Refuse one that would unpack to more than this. */
const MAX_UNPACKED_BYTES = 500_000_000;

const PASSWORD_PROTECTED = "It is password-protected.";

export async function parseDocument(bytes: Buffer, extension: string): Promise<ExtractedDocument> {
  if (extension === ".pdf") return parsePdf(bytes);
  checkOfficeFile(bytes);
  return extension === ".docx" ? parseWord(bytes) : parseExcel(bytes);
}

// --- PDF ---------------------------------------------------------------------

async function parsePdf(bytes: Buffer): Promise<ExtractedDocument> {
  let pdf;
  try {
    pdf = await getDocumentProxy(new Uint8Array(bytes));
  } catch (err) {
    if ((err as Error).name === "PasswordException") throw new DocumentError(PASSWORD_PROTECTED);
    throw new DocumentError("It is damaged or not a real PDF.");
  }
  try {
    return await readPages(pdf);
  } finally {
    await pdf.loadingTask.destroy(); // frees its memory before the next file
  }
}

async function readPages(pdf: Awaited<ReturnType<typeof getDocumentProxy>>): Promise<ExtractedDocument> {
  const { text: pages } = await extractText(pdf, { mergePages: false });

  // Values typed into a form are not part of the page text.
  const fields = new Map<number, string[]>();
  for (const field of await extractFormFields(pdf).catch(() => [])) {
    if (!field.value || field.value === "Off") continue;
    const page = field.pageNumber ?? 1;
    fields.set(page, [...(fields.get(page) ?? []), `${field.name}: ${field.value}`]);
  }

  const doc = new DocumentBuilder();
  const empty: number[] = [];
  pages.forEach((pageText, i) => {
    const page = i + 1;
    const text = [pageText.trim(), ...(fields.has(page) ? ["Form fields:", ...fields.get(page)!] : [])].filter(Boolean).join("\n");
    if (!text) empty.push(page);
    else doc.add({ label: `page ${page}`, name: String(page) }, `[page ${page}]\n${text}`);
  });
  if (empty.length === pages.length) {
    throw new DocumentError(`It has no text, so it is probably a scan. Its pages (1 to ${pages.length}) can be shown as pictures instead.`);
  }
  if (empty.length > 0) doc.note(`No text on ${empty.length} of ${pages.length} pages (blank or scanned): ${shorten(empty)}. They can be shown as pictures instead.`);
  return doc.build("PDF");
}

const shorten = (pages: number[]) => pages.slice(0, 10).join(", ") + (pages.length > 10 ? ", ..." : "");

// --- Word --------------------------------------------------------------------

async function parseWord(bytes: Buffer): Promise<ExtractedDocument> {
  const { value: html } = await mammoth.convertToHtml(
    { buffer: bytes },
    { convertImage: mammoth.images.imgElement(async () => ({ src: "" })) },
  );
  const doc = new DocumentBuilder();
  for (const { heading, text } of splitHtml(html)) {
    doc.add({ label: heading && `section "${heading}"`, name: heading }, text);
  }
  const result = doc.build("Word");
  if (!result.text.trim()) throw new DocumentError("It has no text.");
  return result;
}

const ENTITIES: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&amp;": "&" };
const unescape = (text: string) => text.replace(/&(?:lt|gt|quot|#39|amp);/g, (e) => ENTITIES[e]);

/** Mammoth's simple HTML as plain text, cut at each heading. */
function splitHtml(html: string): Array<{ heading: string; text: string }> {
  const parts: Array<{ heading: string; text: string }> = [];
  let part = { heading: "", text: "" };
  let headingStart = -1;
  let cellDepth = 0;

  const finish = () => {
    part.text = part.text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    if (part.text) parts.push(part);
  };
  for (const [token, close, tag] of html.matchAll(/<(\/?)([a-z0-9]+)[^>]*>|[^<]+/g)) {
    if (tag === undefined) part.text += unescape(token);
    else if (/^h[1-6]$/.test(tag) && cellDepth === 0) {
      if (!close) {
        finish();
        part = { heading: "", text: `${"#".repeat(Number(tag[1]))} ` };
        headingStart = part.text.length;
      } else {
        part.heading = part.text.slice(headingStart).replace(/\s+/g, " ").trim().slice(0, 100);
        part.text += "\n";
      }
    } else if (tag === "td" || tag === "th") {
      cellDepth += close ? -1 : 1;
      if (close) part.text = `${part.text.trimEnd()} | `;
    } else if (tag === "li" && !close) part.text += "- ";
    else if (tag === "br" || (close && /^(p|li|tr|table)$/.test(tag))) {
      // A table row stays on one line, whatever its cells contain.
      part.text += cellDepth > 0 ? " " : "\n";
    }
  }
  finish();
  return parts;
}

// --- Excel -------------------------------------------------------------------

async function parseExcel(bytes: Buffer): Promise<ExtractedDocument> {
  const doc = new DocumentBuilder();
  for (const { sheet, data } of await readExcelFile(bytes)) {
    const rows = data.flatMap((cells, i) => {
      const values = cells.map(formatCell);
      while (values.length > 0 && !values.at(-1)) values.pop();
      return values.length > 0 ? [`row ${i + 1}: ${values.join(" | ")}`] : [];
    });
    if (rows.length === 0) continue;
    doc.add({ label: `sheet "${sheet}"`, name: sheet, header: rows[0] }, `[sheet "${sheet}"]\n${rows.join("\n")}`);
  }
  const result = doc.build("Excel");
  if (!result.text) throw new DocumentError("All its sheets are empty.");
  return result;
}

function formatCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) {
    const iso = value.toISOString();
    if (value.getUTCFullYear() < 1901) return iso.slice(11, 16); // a time without a date
    return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso.slice(0, 16).replace("T", " ");
  }
  // 15 digits is what Excel keeps: 0.1 + 0.2 shows as 0.3.
  if (typeof value === "number") return String(Number(value.toPrecision(15)));
  return String(value).replace(/\s+/g, " ").trim();
}

// --- Checks before parsing ----------------------------------------------------

function checkOfficeFile(bytes: Buffer): void {
  // Office wraps password-protected files in its old container format.
  if (bytes.subarray(0, 8).toString("hex") === "d0cf11e0a1b11ae1") throw new DocumentError(PASSWORD_PROTECTED);

  // Add up the sizes in the zip's file list.
  const end = bytes.lastIndexOf("PK\x05\x06");
  if (end < 0 || end + 22 > bytes.length) throw new DocumentError("It is damaged or not a real Office file.");
  let position = bytes.readUInt32LE(end + 16);
  let unpacked = 0;
  while (position + 46 <= bytes.length && bytes.readUInt32LE(position) === 0x02014b50) {
    unpacked += bytes.readUInt32LE(position + 24);
    position += 46 + bytes.readUInt16LE(position + 28) + bytes.readUInt16LE(position + 30) + bytes.readUInt16LE(position + 32);
  }
  if (unpacked > MAX_UNPACKED_BYTES) throw new DocumentError("It unpacks to too much data.");
}
