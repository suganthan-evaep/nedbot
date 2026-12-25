/** PDFs that an MCP server passes on unopened, such as a mail attachment. They are read here, and never saved. */
import type { Extractor } from "../documents/extractor.ts";
import { DocumentError, type ExtractedDocument } from "../documents/types.ts";
import { toImagePart, type ImageReader } from "../images/reader.ts";
import type { JsonSchemaProperty } from "../llm/types.ts";
import { showText } from "../tools/files.ts";
import { describePicture, REGION_PARAMETER, toRegion } from "../tools/read-image.ts";
import { ToolError, type TextWithImages, type ToolArgs } from "../tools/registry.ts";

/** What the app adds to a tool that returns a PDF. The server doesn't get these. */
export const PDF_PARAMETERS: Record<string, JsonSchemaProperty> = {
  page: { type: "integer", description: "Start reading at this page, counted from 1." },
  offset: { type: "integer", description: "Start reading here: a character position from an earlier call." },
  look_at_page: { type: "integer", description: "Show this page as a picture instead of its text, for scanned pages. One page per call." },
  region: { ...REGION_PARAMETER, description: `Only with look_at_page. ${REGION_PARAMETER.description}` },
};

export const PDF_HINT = "Returns its text, a part at a time, and says how to read on. For a scanned page, use look_at_page.";

export class PdfAttachments {
  // Reading on through a long PDF shouldn't download and open it again for every part.
  private last?: { key: string; document: ExtractedDocument };
  private documents: Extractor;
  private images: ImageReader;

  constructor(documents: Extractor, images: ImageReader) {
    this.documents = documents;
    this.images = images;
  }

  /** `key` tells one PDF from another. */
  async show(tool: string, key: string, args: ToolArgs, download: () => Promise<Uint8Array>): Promise<string | TextWithImages> {
    const region = toRegion(args.region);
    if (region && args.look_at_page === undefined) throw new ToolError("region only works together with look_at_page.");
    try {
      if (args.look_at_page !== undefined) {
        const picture = await this.images.read({ bytes: await download(), page: args.look_at_page as number, region });
        return { text: [describePicture(picture, region), ...picture.notes].join(" "), images: [toImagePart(picture)] };
      }
      if (this.last?.key !== key) this.last = { key, document: await this.documents.extractPdf(await download()) };
      return showText(tool, this.last.document, { section: args.page === undefined ? undefined : String(args.page), offset: args.offset as number | undefined });
    } catch (err) {
      if (err instanceof DocumentError) throw new ToolError(`Can't show that PDF. ${err.message}`);
      throw err;
    }
  }
}
