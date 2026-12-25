import type { DocumentIndex } from "../documents/document-index.ts";
import { resolveGranted } from "./files.ts";
import { wrapUntrusted, type Tool } from "./registry.ts";

const MAX_UNREADABLE_LISTED = 5;

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

export function searchDocumentsTool(allowedFolders: string[], index: DocumentIndex): Tool<string> {
  return {
    name: "search_documents",
    description:
      "Search inside all documents in the granted folders (PDF, Word, Excel and text files) and get the best matching passages, " +
      "each with its file, page, sheet or section, and offset. It matches words, not meaning: use the key words the document itself " +
      "is likely to contain, add synonyms, and search again with other words if nothing fits. Put words in double quotes to find an exact phrase. " +
      "To see more around a passage, call read_file with its path and offset.",
    risk: "read",
    localData: true,
    private: true,
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Key words and synonyms, e.g. 'terminate cancel notice period lease'." },
        path: { type: "string", description: "Search only this folder or file. Omit to search everything." },
      },
      required: ["query"],
    },
    async run(args) {
      const within = typeof args.path === "string" ? await resolveGranted(allowedFolders, args.path) : undefined;
      const { results, searched, waiting, onlineOnly, unreadable } = await index.search(String(args.query), within);

      const status = [`Searched ${count(searched, "file")}, found ${count(results.length, "passage")}.`];
      if (results.length === 0) status.push("Try other words, or list_files to see what is there.");
      if (waiting > 0) status.push(`${count(waiting, "file")} still being indexed, so this may be incomplete. Tell the user to ask again in a few minutes.`);
      if (unreadable.length > 0) status.push(`${count(unreadable.length, "file")} could not be read (listed last). Mention that only if the answer could be in one of them.`);
      if (onlineOnly > 0) {
        status.push(`${count(onlineOnly, "file")} not searched because they are online-only in OneDrive. The user can right-click them in File Explorer and choose "Always keep on this device".`);
      }

      const parts = results.map((r, i) => {
        const place = [r.path, r.label, `offset ${r.start}`].filter(Boolean).join(", ");
        return `[${i + 1}] ${place}${r.note ? `\n(${r.note})` : ""}\n${r.text}`;
      });
      if (unreadable.length > 0) {
        const listed = unreadable.slice(0, MAX_UNREADABLE_LISTED).map((u) => `- ${u.path}: ${u.reason}`);
        if (unreadable.length > listed.length) listed.push(`- and ${unreadable.length - listed.length} more`);
        parts.push(`Not searched:\n${listed.join("\n")}`);
      }
      return [status.join(" "), ...(parts.length > 0 ? [wrapUntrusted("search_documents", parts.join("\n\n"))] : [])].join("\n");
    },
  };
}
