/**
 * The separate process that parses documents (started by extractor.ts). It gets the file's
 * bytes in a message and sends back text. It can't write files, start programs or read
 * anything but its own code, and it has none of the assistant's keys.
 */
import { parseDocument } from "./parse.ts";
import { DocumentError, type ExtractedDocument } from "./types.ts";

export interface ParseRequest {
  bytes: Uint8Array;
  extension: string;
}

export type ParseResponse = { document: ExtractedDocument } | { error: string };

process.on("message", async ({ bytes, extension }: ParseRequest) => {
  let response: ParseResponse;
  try {
    response = { document: await parseDocument(Buffer.from(bytes), extension) };
  } catch (err) {
    response = { error: err instanceof DocumentError ? err.message : "It is damaged or in a form that can't be read." };
  }
  process.send!(response);
});

// The assistant is gone.
process.on("disconnect", () => process.exit());
