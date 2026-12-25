/** The separate process that turns PDF, Word and Excel files into text (started by extractor.ts). */
import { serve } from "../sandbox/serve.ts";
import { parseDocument } from "./parse.ts";

export interface ParseRequest {
  bytes: Uint8Array;
  extension: string;
}

serve(({ bytes, extension }: ParseRequest) => parseDocument(Buffer.from(bytes), extension));
