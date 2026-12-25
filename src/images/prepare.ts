/**
 * Turns a picture file, or a scanned page of a PDF, into a picture that is safe and cheap to send
 * to the model: upright, no larger than the model can use, on a white background, and written anew,
 * so no metadata (such as the place a photo was taken) survives. Runs only in the separate process
 * (worker.ts), because these files can come from anyone.
 */
import { DocumentError } from "../documents/types.ts";
import { Jimp, MAX_MEGAPIXELS, type Bitmap } from "./jimp.ts";
import { openPdfPage } from "./pdf-page.ts";

const JPEG_MEMORY_MB = 1024;

/**
 * What Claude can use of one picture; it shrinks anything larger itself. It counts a picture in
 * squares of 28 x 28 pixels. See https://platform.claude.com/docs/en/build-with-claude/vision
 */
const MAX_EDGE = 2576;
const MAX_SQUARES = 4784;
const SQUARE = 28;

/** A picture taller than this many times its width is shown from the top, because shrinking it would make it unreadable. */
const MAX_HEIGHT_RATIO = 3;

/** PNG keeps text sharp. A picture that would be larger than this as a PNG is sent as a JPEG. */
const MAX_PNG_BYTES = 1_000_000;
const JPEG_QUALITY = 88;

/** Part of a picture, in the pixels of the picture as it is shown without a region. */
export interface Region {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface Size {
  width: number;
  height: number;
}

export interface Picture {
  bytes: Uint8Array;
  mediaType: "image/jpeg" | "image/png";
  /** What it is, e.g. "JPEG picture" or "PDF page 2 of 5". */
  kind: string;
  /** What the picture leaves out. */
  notes: string[];
  /** Size of the picture sent. */
  size: Size;
  /** Size of the original. */
  original: Size;
  /** The original in the pixels that a region uses. Taller than `size` if only the top is sent. */
  shown: Size;
}

/** The first bytes tell what a file is, whatever its name says. */
export function detectFormat(bytes: Buffer): string {
  const starts = (text: string, at = 0) => bytes.toString("latin1", at, at + text.length) === text;
  if (starts("\xff\xd8\xff")) return "JPEG";
  if (starts("\x89PNG\r\n\x1a\n")) return "PNG";
  if (starts("RIFF") && starts("WEBP", 8)) return "WebP";
  if (starts("GIF87a") || starts("GIF89a")) return "GIF";
  if (starts("BM")) return "BMP";
  if (starts("II*\0") || starts("MM\0*")) return "TIFF";
  if (starts("ftyp", 4) && /^(hei|hev|mif1|msf1|avi[fs])/.test(bytes.toString("latin1", 8, 12))) {
    throw new DocumentError("It is a HEIC or AVIF picture, which I can't open. Save or export it as JPEG or PNG first.");
  }
  throw new DocumentError("It is not a picture I can open (JPEG, PNG, WebP, GIF, BMP, TIFF or a scanned PDF).");
}

async function open(bytes: Buffer, page?: number): Promise<{ image: Bitmap; kind: string; notes: string[]; photo: boolean }> {
  if (bytes.subarray(0, 1024).includes("%PDF-")) {
    const number = page ?? 1;
    const { image, pages, notes } = await openPdfPage(bytes, number);
    return { image, kind: `PDF page ${number} of ${pages}`, notes, photo: false };
  }
  if (page !== undefined) throw new DocumentError("Only a PDF has pages to choose from. Leave out the page.");
  const format = detectFormat(bytes);
  return { image: await decode(bytes), kind: `${format} picture`, notes: [], photo: format === "JPEG" || format === "WebP" };
}

async function decode(bytes: Buffer): Promise<Bitmap> {
  const limit = { maxResolutionInMP: MAX_MEGAPIXELS };
  try {
    // Photos are turned upright, because the model doesn't get the tag that says how the camera was held.
    return (await Jimp.fromBuffer(bytes, {
      "image/bmp": limit,
      "image/gif": limit,
      "image/jpeg": { ...limit, maxMemoryUsageInMB: JPEG_MEMORY_MB },
      "image/png": limit,
      "image/tiff": limit,
      "image/webp": limit,
    })) as Bitmap;
  } catch (err) {
    if (/exceed|limit/i.test(`${(err as Error).name} ${(err as Error).message}`)) {
      throw new DocumentError(`It has too many pixels (the limit is ${MAX_MEGAPIXELS} megapixels).`);
    }
    throw err;
  }
}

/** The largest size with the same shape that the model uses without shrinking it. */
export function fit({ width, height }: Size): Size {
  const squares = (n: number) => Math.ceil(n / SQUARE);
  const at = (scale: number): Size => ({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) });
  const fits = (s: Size) => Math.max(squares(s.width), squares(s.height)) * SQUARE <= MAX_EDGE && squares(s.width) * squares(s.height) <= MAX_SQUARES;
  if (fits({ width, height })) return { width, height };
  let [low, high] = [0, 1];
  while (high - low > 1e-5) {
    const middle = (low + high) / 2;
    if (fits(at(middle))) low = middle;
    else high = middle;
  }
  return at(low);
}

/** See-through parts would turn black. */
function onWhite({ bitmap: { data } }: Bitmap): void {
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3];
    if (alpha === 255) continue;
    for (let c = i; c < i + 3; c++) data[c] = Math.round((data[c] * alpha + 255 * (255 - alpha)) / 255);
    data[i + 3] = 255;
  }
}

export async function preparePicture(bytes: Buffer, { region, page }: { region?: Region; page?: number } = {}): Promise<Picture> {
  const { image, kind, notes, photo } = await open(bytes, page);
  const original: Size = { width: image.bitmap.width, height: image.bitmap.height };

  const visible: Size = { width: original.width, height: Math.min(original.height, original.width * MAX_HEIGHT_RATIO) };
  const fitted = fit(visible);
  const scale = fitted.width / visible.width;
  const shown: Size = visible.height === original.height ? fitted : { width: fitted.width, height: Math.round(original.height * scale) };

  const area = region ? toOriginal(region, scale, original, shown) : { left: 0, top: 0, ...visible };
  if (area.width < original.width || area.height < original.height) {
    image.crop({ x: area.left, y: area.top, w: area.width, h: area.height });
  }
  const size = fit(area);
  if (size.width < area.width || size.height < area.height) image.resize({ w: size.width, h: size.height });
  onWhite(image);

  const about = { kind, notes, size, original, shown };
  // icc: false converts the colours to the standard ones instead of adding a colour profile.
  if (!photo) {
    const sharp = await image.getBuffer("image/png", { deflateLevel: 6, icc: false });
    if (sharp.length <= MAX_PNG_BYTES) return { bytes: sharp, mediaType: "image/png", ...about };
  }
  const small = await image.getBuffer("image/jpeg", { quality: JPEG_QUALITY, icc: false });
  return { bytes: small, mediaType: "image/jpeg", ...about };
}

function toOriginal(region: Region, scale: number, original: Size, shown: Size): Region {
  const clamp = (n: number, max: number) => Math.min(Math.max(Math.round(n / scale), 0), max);
  const left = clamp(region.left, original.width);
  const top = clamp(region.top, original.height);
  const width = clamp(region.left + region.width, original.width) - left;
  const height = clamp(region.top + region.height, original.height) - top;
  if (width < 1 || height < 1) {
    throw new DocumentError(`That region is outside the picture, which is ${shown.width} x ${shown.height} pixels as shown.`);
  }
  return { left, top, width, height };
}
