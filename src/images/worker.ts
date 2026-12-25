/** The separate process that opens pictures (started by reader.ts). */
import { serve } from "../sandbox/serve.ts";
import { preparePicture, type Region } from "./prepare.ts";

export interface PictureRequest {
  bytes: Uint8Array;
  region?: Region;
  /** Which page of a PDF. */
  page?: number;
}

serve(({ bytes, ...options }: PictureRequest) => preparePicture(Buffer.from(bytes), options));
