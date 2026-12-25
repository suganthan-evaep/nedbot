/** Makes picture files for the tests. */
import { deflateSync } from "node:zlib";
import { createJimp } from "@jimp/core";
import bmp from "@jimp/js-bmp";
import gif from "@jimp/js-gif";
import jpeg from "@jimp/js-jpeg";
import png from "@jimp/js-png";
import tiff from "@jimp/js-tiff";
import webp from "@jimp/wasm-webp";

const Jimp = createJimp({ formats: [bmp, gif, jpeg, png, tiff, webp], plugins: [] });

export const RED = 0xff0000ff;
export const BLUE = 0x0000ffff;
type Mime = "image/bmp" | "image/gif" | "image/jpeg" | "image/png" | "image/tiff" | "image/webp";

/** A picture whose left half has one colour and whose right half has another. */
export async function picture(width: number, height: number, mime: Mime, left = RED, right = BLUE): Promise<Buffer> {
  const image = new Jimp({ width, height, color: left });
  for (let y = 0; y < height; y++) {
    for (let x = Math.floor(width / 2); x < width; x++) image.bitmap.data.writeUInt32BE(right, (y * width + x) * 4);
  }
  return image.getBuffer(mime);
}

/** The colour at a place, as "red", "blue", "white", "black" or its numbers. */
export async function colourAt(file: Uint8Array | string, x: number, y: number): Promise<string> {
  const { bitmap } = await open(file);
  const [r, g, b] = bitmap.data.subarray((y * bitmap.width + x) * 4);
  const near = (...want: number[]) => [r, g, b].every((v, i) => Math.abs(v - want[i]) < 30);
  return near(255, 0, 0) ? "red" : near(0, 0, 255) ? "blue" : near(255, 255, 255) ? "white" : near(0, 0, 0) ? "black" : `${r},${g},${b}`;
}

export async function sizeOf(file: Uint8Array | string): Promise<{ width: number; height: number }> {
  const { width, height } = (await open(file)).bitmap;
  return { width, height };
}

const open = (file: Uint8Array | string) => Jimp.fromBuffer(typeof file === "string" ? Buffer.from(file, "base64") : Buffer.from(file));

/** Adds what a phone adds to a photo: how it was held (6 = turn it a quarter to the right), and where it was taken. */
export function withExif(photo: Buffer, orientation: number, place: string): Buffer {
  const text = Buffer.from(`${place}\0`, "latin1");
  const tiffData = Buffer.alloc(8 + 2 + 2 * 12 + 4);
  tiffData.write("II*\0", "latin1");
  tiffData.writeUInt32LE(8, 4);
  tiffData.writeUInt16LE(2, 8);
  const tag = (at: number, id: number, type: number, count: number, value: number) => {
    tiffData.writeUInt16LE(id, at);
    tiffData.writeUInt16LE(type, at + 2);
    tiffData.writeUInt32LE(count, at + 4);
    tiffData.writeUInt32LE(value, at + 8);
  };
  tag(10, 0x010e, 2, text.length, tiffData.length); // description
  tag(22, 0x0112, 3, 1, orientation);
  const body = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiffData, text]);
  const header = Buffer.from([0xff, 0xe1, 0, 0]);
  header.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([photo.subarray(0, 2), header, body, photo.subarray(2)]);
}

/** A PNG that claims this size, whatever its pixel data unpacks to. */
export function pngClaiming(width: number, height: number, pixels: Buffer): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "latin1");
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6], 8);
  return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", header), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))]);
}

function crc32(data: Buffer): number {
  let crc = ~0;
  for (const byte of data) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

interface PdfPicture {
  /** A JPEG, or black dots on nothing: one character per pixel, "#" for black. */
  image: Buffer | string[];
  /** How the picture is stored, if it isn't a JPEG. */
  filter?: string;
  width: number;
  height: number;
  /** Where it goes on the page: left, bottom, width, height. A page is 200 wide and 300 high. */
  at: [number, number, number, number];
}

/** A PDF as a scanner makes it: pages of pictures, optionally with text or marked as turned. */
export function scannedPdf(pages: Array<{ pictures: PdfPicture[]; text?: string; rotate?: number }>): Buffer {
  const objects: Buffer[] = [];
  const add = (dict: string, stream?: Buffer) => {
    const body = stream ? [Buffer.from(`<< ${dict} /Length ${stream.length} >>\nstream\n`, "latin1"), stream, Buffer.from("\nendstream")] : [Buffer.from(`<< ${dict} >>`)];
    return objects.push(Buffer.concat(body)) + 2; // objects 1 and 2 are the catalog and the page list
  };
  const font = add("/Type /Font /Subtype /Type1 /BaseFont /Helvetica");
  const kids = pages.map(({ pictures, text, rotate = 0 }) => {
    const images = pictures.map(({ image, width, height, filter = "/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode" }) =>
      Buffer.isBuffer(image)
        ? add(`/Type /XObject /Subtype /Image /Width ${width} /Height ${height} ${filter}`, image)
        : add(`/Type /XObject /Subtype /Image /ImageMask true /Width ${width} /Height ${height} /BitsPerComponent 1`, toBits(image)),
    );
    const drawing = pictures.map(({ at: [x, y, w, h] }, i) => `q ${w} 0 0 ${h} ${x} ${y} cm /P${i} Do Q`);
    const content = add("", Buffer.from([...drawing, ...(text ? [`BT /F1 12 Tf 20 150 Td (${text}) Tj ET`] : [])].join("\n")));
    const names = images.map((id, i) => `/P${i} ${id} 0 R`).join(" ");
    return add(`/Type /Page /Parent 2 0 R /MediaBox [0 0 200 300] /Rotate ${rotate} /Contents ${content} 0 R /Resources << /Font << /F1 ${font} 0 R >> /XObject << ${names} >> >>`);
  });

  const all = [Buffer.from("<< /Type /Catalog /Pages 2 0 R >>"), Buffer.from(`<< /Type /Pages /Count ${kids.length} /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] >>`), ...objects];
  let file = Buffer.from("%PDF-1.4\n");
  const offsets = all.map((object, i) => {
    const at = file.length;
    file = Buffer.concat([file, Buffer.from(`${i + 1} 0 obj\n`), object, Buffer.from("\nendobj\n")]);
    return `${String(at).padStart(10, "0")} 00000 n \n`;
  });
  const end = `xref\n0 ${all.length + 1}\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size ${all.length + 1} /Root 1 0 R >>\nstartxref\n${file.length}\n%%EOF`;
  return Buffer.concat([file, Buffer.from(end)]);
}

/** In a mask, a 0 bit is painted. Each row starts at a new byte. */
function toBits(rows: string[]): Buffer {
  return Buffer.concat(rows.map((row) => {
    const bytes = Buffer.alloc(Math.ceil(row.length / 8), 0xff);
    [...row].forEach((dot, x) => dot === "#" && (bytes[x >> 3] &= ~(0x80 >> (x & 7))));
    return bytes;
  }));
}
