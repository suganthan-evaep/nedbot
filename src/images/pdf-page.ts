/** Rebuilds a scanned PDF page from the pictures on it. Runs only in the separate process (worker.ts). */
import { extractImages, getDocumentProxy } from "unpdf";
import { DocumentError } from "../documents/types.ts";
import { Jimp, MAX_MEGAPIXELS, type Bitmap } from "./jimp.ts";

const MAX_PIXELS = MAX_MEGAPIXELS * 1_000_000;

/** Below this share of the page, its pictures are probably not a scan of the whole page. */
const WHOLE_PAGE = 0.5;

export interface PdfPage {
  image: Bitmap;
  pages: number;
  notes: string[];
}

/**
 * There is no drawing of text or lines here: that needs a native library, which the locked-down
 * process can't load. A scanned page doesn't need it, because it consists of pictures.
 */
export async function openPdfPage(bytes: Buffer, number: number): Promise<PdfPage> {
  let pdf;
  try {
    pdf = await getDocumentProxy(new Uint8Array(bytes), { maxImageSize: MAX_PIXELS });
  } catch (err) {
    if ((err as Error).name === "PasswordException") throw new DocumentError("It is password-protected.");
    throw new DocumentError("It is damaged or not a real PDF.");
  }
  try {
    return await rebuildPage(pdf, number);
  } finally {
    await pdf.loadingTask.destroy(); // frees its memory before the next page
  }
}

async function rebuildPage(pdf: Awaited<ReturnType<typeof getDocumentProxy>>, number: number): Promise<PdfPage> {
  if (number < 1 || number > pdf.numPages) throw new DocumentError(`It has no page ${number}: its pages are 1 to ${pdf.numPages}.`);

  const page = await pdf.getPage(number);
  const hasText = (await page.getTextContent()).items.some((item) => "str" in item && item.str.trim() !== "");
  const parts = (await extractImages(pdf, number)).filter((p) => p.width > 0 && p.height > 0);
  if (parts.length === 0) {
    throw new DocumentError(`Page ${number} has no picture that can be shown.${hasText ? " It has text, which read_file can read." : ""}`);
  }

  const box = around(parts.map((p) => p.bounds));
  const notes = hasText ? ["This page also has text, which read_file can read."] : [];
  const [left, bottom, right, top] = page.view;
  if (box.width * box.height < WHOLE_PAGE * (right - left) * (top - bottom)) {
    notes.push("Only the pictures on this page are shown, not the text or drawings around them.");
  }
  const toBitmap = (p: Part) => new Jimp({ data: Buffer.from(p.data.buffer, p.data.byteOffset, p.data.byteLength), width: p.width, height: p.height }) as Bitmap;
  const image = parts.length === 1 ? toBitmap(parts[0]) : combine(parts, box, toBitmap);
  return { image: turn(image, page.rotate), pages: pdf.numPages, notes };
}

type Part = Awaited<ReturnType<typeof extractImages>>[number];
type Bounds = Part["bounds"];

function around(boxes: Bounds[]): Bounds {
  const x = Math.min(...boxes.map((b) => b.x));
  const y = Math.min(...boxes.map((b) => b.y));
  return { x, y, width: Math.max(...boxes.map((b) => b.x + b.width)) - x, height: Math.max(...boxes.map((b) => b.y + b.height)) - y };
}

/** Some scanners cut a page into strips, or into a background and the letters on it. Put them back in place. */
function combine(parts: Part[], box: Bounds, toBitmap: (part: Part) => Bitmap): Bitmap {
  // As sharp as the sharpest part that matters, within the pixel limit.
  const large = parts.filter((p) => p.bounds.width * p.bounds.height > 0.05 * box.width * box.height);
  const density = Math.max(...(large.length > 0 ? large : parts).map((p) => p.width / p.bounds.width));
  const scale = Math.min(density, Math.sqrt(MAX_PIXELS / (box.width * box.height)));

  const page = new Jimp({ width: Math.max(1, Math.round(box.width * scale)), height: Math.max(1, Math.round(box.height * scale)), color: 0xffffffff }) as Bitmap;
  for (const part of parts) {
    const { bounds } = part;
    // Rounding the edges instead of the sizes keeps strips from drifting apart. PDF counts from the bottom.
    const [x, y] = [Math.round((bounds.x - box.x) * scale), Math.round((box.y + box.height - bounds.y - bounds.height) * scale)];
    const w = Math.round((bounds.x + bounds.width - box.x) * scale) - x;
    const h = Math.round((box.y + box.height - bounds.y) * scale) - y;
    if (w < 1 || h < 1) continue;
    const bitmap = toBitmap(part);
    if (w !== part.width || h !== part.height) bitmap.resize({ w, h });
    page.composite(bitmap, x, y);
  }
  return page;
}

/** A page can say that it must be turned to be read. */
function turn(image: Bitmap, degrees: number): Bitmap {
  const quarter = (((degrees / 90) % 4) + 4) % 4;
  if (quarter === 0) return image;
  const { data, width, height } = image.bitmap;
  const turned = new Jimp(quarter === 2 ? { width, height } : { width: height, height: width }) as Bitmap;
  const out = turned.bitmap;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [tx, ty] = quarter === 1 ? [height - 1 - y, x] : quarter === 2 ? [width - 1 - x, height - 1 - y] : [y, width - 1 - x];
      out.data.writeUInt32LE(data.readUInt32LE((y * width + x) * 4), (ty * out.width + tx) * 4);
    }
  }
  return turned;
}
