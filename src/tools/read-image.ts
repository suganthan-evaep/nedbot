import fs from "node:fs/promises";
import { DocumentError } from "../documents/types.ts";
import type { Picture, Region } from "../images/prepare.ts";
import { checkSize, toImagePart, type ImageReader } from "../images/reader.ts";
import type { JsonSchemaProperty } from "../llm/types.ts";
import { folderList, resolveGranted } from "./files.ts";
import { ToolError, type TextWithImages, type Tool } from "./registry.ts";

const REGION_KEYS = ["left", "top", "width", "height"] as const;

/** Lets the model zoom in. Shared with the MCP tools that return a picture file. */
export const REGION_PARAMETER: JsonSchemaProperty = {
  type: "object",
  description: "Only this part, in pixels of the picture as shown without a region, counted from its top left corner.",
  properties: Object.fromEntries(REGION_KEYS.map((key) => [key, { type: "integer" }])),
  required: [...REGION_KEYS],
};

export function readImageTool(allowedFolders: string[], images: ImageReader): Tool<TextWithImages> {
  return {
    name: "read_image",
    description:
      `Look at a picture file: a photo, screenshot, scan, chart or drawing (JPEG, PNG, WebP, GIF, BMP or TIFF), ` +
      `or at a scanned page of a PDF file, which read_file finds no text on. ` +
      `Only files inside these granted folders are accessible: ${folderList(allowedFolders)}. ` +
      "Relative paths are resolved against the first granted folder. A large picture is shown smaller, and only the first frame or page of a file with several. " +
      "To read small text or fine detail, call it again with a region to see that part at full sharpness.",
    risk: "read",
    localData: true,
    private: true,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path of the picture or PDF." },
        page: { type: "integer", description: "Which page of a PDF, counted from 1. Only for PDFs. For several pages, make several calls." },
        region: REGION_PARAMETER,
      },
      required: ["path"],
    },
    // The picture stays out of the log, but which file was opened is worth recording.
    auditContext: (args) => ({ path: args.path, ...(args.page === undefined ? {} : { page: args.page }) }),
    async run(args) {
      const file = await resolveGranted(allowedFolders, String(args.path));
      const stat = await fs.stat(file);
      if (!stat.isFile()) throw new ToolError(`Not a file: "${args.path}".`);
      const region = toRegion(args.region);
      try {
        checkSize(stat.size);
        const picture = await images.read({ bytes: await fs.readFile(file), region, page: args.page as number | undefined });
        return { text: [describePicture(picture, region), ...picture.notes].join(" "), images: [toImagePart(picture)] };
      } catch (err) {
        if (err instanceof DocumentError) throw new ToolError(`Can't show "${args.path}". ${err.message}`);
        throw err;
      }
    },
  };
}

export function toRegion(value: unknown): Region | undefined {
  if (value === undefined) return undefined;
  const region = value as Record<string, unknown>;
  for (const key of REGION_KEYS) {
    if (!Number.isInteger(region[key])) throw new ToolError(`region needs whole numbers for ${REGION_KEYS.join(", ")}.`);
  }
  return region as unknown as Region;
}

const pixels = ({ width, height }: { width: number; height: number }) => `${width} x ${height} pixels`;

/** Says what is shown, and how to see more of it with a region. */
export function describePicture({ kind, size, original, shown }: Picture, region?: Region): string {
  if (region) return `${kind}, only the part at left ${region.left}, top ${region.top}: ${pixels(region)} of ${pixels(shown)}, shown at ${pixels(size)}.`;
  if (size.height < shown.height) {
    return (
      `${kind}, ${pixels(original)}. It is very tall, so only the top is shown: ${pixels(size)} of ${pixels(shown)}. ` +
      `To see further down, use a region with top ${size.height} or more.`
    );
  }
  const shrunk = size.width < original.width;
  return `${kind}, ${pixels(original)}${shrunk ? `, shown smaller at ${pixels(size)}. Use a region to see part of it more sharply` : ""}.`;
}
