import path from "node:path";
import { DocumentError } from "../documents/types.ts";
import type { ImagePart } from "../llm/types.ts";
import { ParserProcess } from "../sandbox/parser-process.ts";
import type { Picture } from "./prepare.ts";
import type { PictureRequest } from "./worker.ts";

const MAX_IMAGE_BYTES = 50_000_000;

/** Gets pictures ready for the model. They are opened in a separate process, one at a time. */
export class ImageReader extends ParserProcess<PictureRequest, Picture> {
  constructor(timeoutMs?: number) {
    super(path.join(import.meta.dirname, "worker.ts"), timeoutMs);
  }

  /** Throws a DocumentError if it isn't a picture that can be opened. */
  async read(request: PictureRequest): Promise<Picture> {
    checkSize(request.bytes.length);
    return this.parse(request);
  }
}

/** Call this before reading a file into memory. */
export function checkSize(bytes: number): void {
  if (bytes > MAX_IMAGE_BYTES) throw new DocumentError(`It is too large (${bytes} bytes, limit ${MAX_IMAGE_BYTES}).`);
}

export const toImagePart = ({ mediaType, bytes }: Picture): ImagePart => ({ mediaType, data: Buffer.from(bytes).toString("base64") });
