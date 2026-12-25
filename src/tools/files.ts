import fs from "node:fs/promises";
import path from "node:path";
import type { Extractor } from "../documents/extractor.ts";
import { cutPoint } from "../documents/passages.ts";
import { DocumentError, type ExtractedDocument, type Section } from "../documents/types.ts";
import { ToolError, wrapUntrusted, type Tool } from "./registry.ts";

const MAX_READ_CHARS = 12_000;
const MAX_SECTIONS_LISTED = 40;
const MAX_LIST_ENTRIES = 200;

const caseFold = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);

/** True if `target` is `root` itself or somewhere beneath it. Both must be real absolute paths. */
export function isInside(root: string, target: string): boolean {
  const rel = path.relative(caseFold(root), caseFold(target));
  if (rel === "") return true;
  return rel.split(path.sep)[0] !== ".." && !path.isAbsolute(rel);
}

/**
 * Turn a user/model-supplied path into a real path inside a granted folder.
 * Relative paths are resolved against the first granted folder.
 * Symlinks and junctions are resolved BEFORE the check, so they can't escape.
 */
export async function resolveGranted(allowedFolders: string[], input: string): Promise<string> {
  if (input.includes("\0")) throw new ToolError("Invalid path.");
  const absolute = path.resolve(allowedFolders[0], input);

  // Lexical check first: gives a clear error for ../ tricks without touching the disk.
  if (!allowedFolders.some((root) => isInside(root, absolute))) {
    throw new ToolError(`Access denied: "${input}" is outside the granted folders.`);
  }

  let real: string;
  try {
    real = await fs.realpath(absolute);
  } catch {
    throw new ToolError(`Not found: "${input}".`);
  }

  // Real-path check: catches symlinks/junctions that point outside.
  if (!allowedFolders.some((root) => isInside(root, real))) {
    throw new ToolError(`Access denied: "${input}" resolves outside the granted folders.`);
  }
  return real;
}

export const folderList = (folders: string[]) => folders.map((f) => `"${f}"`).join(", ");

export function listFilesTool(allowedFolders: string[]): Tool {
  return {
    name: "list_files",
    description:
      `List files and subfolders in a folder. Only these granted folders (and their subfolders) are accessible: ${folderList(allowedFolders)}. ` +
      "Relative paths are resolved against the first granted folder.",
    risk: "read",
    localData: true,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Folder path. Omit or use '.' for the first granted folder." },
      },
    },
    async run(args) {
      const dir = await resolveGranted(allowedFolders, typeof args.path === "string" ? args.path : ".");
      const stat = await fs.stat(dir);
      if (!stat.isDirectory()) throw new ToolError(`Not a folder: "${args.path}".`);

      const entries = await fs.readdir(dir, { withFileTypes: true });
      const lines: string[] = [];
      for (const entry of entries.slice(0, MAX_LIST_ENTRIES)) {
        if (entry.isDirectory()) {
          lines.push(`[dir]  ${entry.name}`);
        } else {
          const size = await fs.stat(path.join(dir, entry.name)).then((s) => `${s.size} bytes`, () => "?");
          lines.push(`[file] ${entry.name} (${size})`);
        }
      }
      if (entries.length > MAX_LIST_ENTRIES) {
        lines.push(`…and ${entries.length - MAX_LIST_ENTRIES} more entries`);
      }
      return `Contents of ${dir}:\n${lines.join("\n") || "(empty)"}`;
    },
  };
}

export function readFileTool(allowedFolders: string[], extractor: Extractor): Tool<string> {
  // Reading on through a long file shouldn't parse it again for every part.
  let last: { key: string; document: ExtractedDocument } | undefined;

  async function read(file: string): Promise<ExtractedDocument> {
    const stat = await fs.stat(file);
    const key = `${file}|${stat.size}|${stat.mtimeMs}`;
    if (last?.key !== key) last = { key, document: await extractor.extract(file) };
    return last.document;
  }

  return {
    name: "read_file",
    description:
      `Read a PDF, Word (.docx), Excel (.xlsx) or text file. Only files inside these granted folders are accessible: ${folderList(allowedFolders)}. ` +
      "Relative paths are resolved against the first granted folder. " +
      `Returns up to ${MAX_READ_CHARS} characters and says how to read on. Start anywhere with section or offset.`,
    risk: "read",
    localData: true,
    private: true,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path of the file to read." },
        section: { type: "string", description: "Where to start: a page number (PDF), sheet name (Excel) or heading (Word)." },
        offset: { type: "integer", description: "Where to start, as a character position from search_documents or an earlier read_file." },
      },
      required: ["path"],
    },
    // The contents stay out of the log, but which file was read is worth recording.
    auditContext: (args) => ({ path: args.path }),
    async run(args) {
      const file = await resolveGranted(allowedFolders, String(args.path));
      if (!(await fs.stat(file)).isFile()) throw new ToolError(`Not a file: "${args.path}".`);

      let document: ExtractedDocument;
      try {
        document = await read(file);
      } catch (err) {
        if (err instanceof DocumentError) throw new ToolError(`Can't read "${args.path}". ${err.message}`);
        throw err;
      }

      return showText("read_file", document, { section: args.section as string | undefined, offset: args.offset as number | undefined });
    },
  };
}

/** One part of a document, and how to get the next one from the same tool. */
export function showText(tool: string, document: ExtractedDocument, from: { section?: string; offset?: number }): string {
  const { kind, text, notes } = document;
  const start = typeof from.section === "string" ? findSection(document, from.section).start : Number(from.offset ?? 0);
  if (start < 0 || (start > 0 && start >= text.length)) {
    throw new ToolError(`There is nothing at offset ${start}: the file has ${text.length} characters.`);
  }
  const end = cutPoint(text, start, start + MAX_READ_CHARS, text.length);
  const status = [
    `${kind} file, characters ${start} to ${end} of ${text.length}.`,
    ...(end < text.length ? [`To read on, call ${tool} with offset ${end}.`] : []),
    ...notes,
  ];
  return `${status.join(" ")}\n${wrapUntrusted(tool, text.slice(start, end))}`;
}

function findSection({ sections }: ExtractedDocument, wanted: string): Section {
  const clean = (s: string) => s.trim().toLowerCase();
  const section = sections.find((s) => s.name && clean(s.name) === clean(wanted));
  if (section) return section;
  const names = sections.map((s) => s.name).filter(Boolean);
  if (names.length === 0) throw new ToolError("This file has no pages, sheets or headings to start from. Use offset instead.");
  const shown = names.slice(0, MAX_SECTIONS_LISTED).join(", ") + (names.length > MAX_SECTIONS_LISTED ? ", ..." : "");
  throw new ToolError(`There is no section "${wanted}" with text. This file has: ${shown}.`);
}
