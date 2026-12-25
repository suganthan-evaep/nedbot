/** A place in a document that an answer can point to: a page, a sheet, or a heading. */
export interface Section {
  /** Shown to the model, e.g. `page 4` or `sheet "Budget"`. Empty when there is nothing to name. */
  label: string;
  /** Page number or sheet name, for asking for this section directly. */
  name: string;
  /** Where the section starts in the document's text. */
  start: number;
  /** Column titles of a table, repeated with every search passage so its rows make sense. */
  header?: string;
}

/** The text of a file, with the sections it is made of in order. */
export interface ExtractedDocument {
  kind: "PDF" | "Word" | "Excel" | "text";
  text: string;
  sections: Section[];
  /** What the text leaves out, e.g. scanned pages. */
  notes: string[];
}

/** A file that can't be read, with a reason meant for the user. */
export class DocumentError extends Error {}

/** Formats that are parsed in the separate process. */
export const PARSED_EXTENSIONS: ReadonlySet<string> = new Set([".pdf", ".docx", ".xlsx", ".xlsm"]);

/** Old binary Office formats, which nothing here can read. */
export const OLD_OFFICE_EXTENSIONS: ReadonlySet<string> = new Set([".doc", ".xls"]);

/** Plain-text files worth searching. `read_file` opens any text file. */
export const TEXT_EXTENSIONS: ReadonlySet<string> = new Set([".txt", ".md", ".csv", ".tsv", ".log", ".json"]);

/** Pictures, which `read_image` opens. */
export const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".tif", ".tiff", ".heic", ".heif", ".avif"]);
