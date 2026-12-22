import fs from "node:fs/promises";
import path from "node:path";
import { ToolError, trimOutput, type Tool } from "./registry.ts";

const MAX_READ_BYTES = 1_000_000;
const MAX_LIST_ENTRIES = 200;

const caseFold = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);

/** True if `target` is `root` itself or somewhere beneath it. Both must be real absolute paths. */
function isInside(root: string, target: string): boolean {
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

const folderList = (folders: string[]) => folders.map((f) => `"${f}"`).join(", ");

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

export function readFileTool(allowedFolders: string[]): Tool {
  return {
    name: "read_file",
    description:
      `Read a text file. Only files inside these granted folders are accessible: ${folderList(allowedFolders)}. ` +
      "Relative paths are resolved against the first granted folder.",
    risk: "read",
    localData: true,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path of the text file to read." },
      },
      required: ["path"],
    },
    async run(args) {
      const file = await resolveGranted(allowedFolders, String(args.path));
      const stat = await fs.stat(file);
      if (!stat.isFile()) throw new ToolError(`Not a file: "${args.path}".`);
      if (stat.size > MAX_READ_BYTES) {
        throw new ToolError(`File is too large (${stat.size} bytes, limit ${MAX_READ_BYTES}).`);
      }
      const buffer = await fs.readFile(file);
      if (buffer.subarray(0, 8192).includes(0)) {
        throw new ToolError("This looks like a binary file, not text.");
      }
      return trimOutput(buffer.toString("utf8"), 8000);
    },
  };
}
