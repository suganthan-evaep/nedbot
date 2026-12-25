import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { audit } from "../audit/log.ts";
import { PROJECT_ROOT } from "../config.ts";
import { isInside } from "../tools/files.ts";
import type { Extractor } from "./extractor.ts";
import { splitPassages } from "./passages.ts";
import { DocumentError, OLD_OFFICE_EXTENSIONS, PARSED_EXTENSIONS, TEXT_EXTENSIONS, type ExtractedDocument } from "./types.ts";

const INDEX_FILE = path.join(PROJECT_ROOT, "data", "document-index.db");
/** Raise this when the tables or the extracted text change: old indexes are then rebuilt. */
const VERSION = 2;

const MAX_RESULTS = 8;
/** So one long document can't push all others out of the results. */
const MAX_RESULTS_PER_FILE = 3;
/** A search waits this long for new and changed files to be indexed. */
const SYNC_WAIT_MS = 20_000;

const SCHEMA = `
  CREATE TABLE files (
    id INTEGER PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    size INTEGER NOT NULL,
    mtime REAL NOT NULL,
    readable INTEGER NOT NULL,
    note TEXT NOT NULL -- why it can't be read, or what is missing from its text
  );
  CREATE TABLE passages (id INTEGER PRIMARY KEY, file_id INTEGER NOT NULL, start INTEGER NOT NULL);
  CREATE INDEX passages_by_file ON passages (file_id);
  -- Word stems for English; combining marks count as letters, which Indian scripts need.
  CREATE VIRTUAL TABLE search USING fts5 (name, label, body, tokenize = "porter unicode61 categories 'L* N* Co Mn Mc'");
  INSERT INTO search (search, rank) VALUES ('rank', 'bm25(2.0, 1.0, 1.0)');
  INSERT INTO search (search, rank) VALUES ('secure-delete', 1);
  PRAGMA user_version = ${VERSION};
`;

/** Words that match nearly everything and say nothing about a document. */
const STOP_WORDS = new Set(
  ("a about an and any are as at be been but by can could did do does for from had has have how i if in into is it its me my " +
    "of on or our should so that the their them then there these they this to was we were what when where which who why will with would you your").split(" "),
);

export interface SearchResult {
  path: string;
  label: string;
  start: number;
  text: string;
  /** What is missing from this file's text, e.g. scanned pages. */
  note: string;
}

export interface SearchResponse {
  results: SearchResult[];
  /** Files that were searched. */
  searched: number;
  /** New or changed files that aren't indexed yet. */
  waiting: number;
  /** Files that exist only in OneDrive's cloud. Reading them would download them, so they are left out. */
  onlineOnly: number;
  unreadable: Array<{ path: string; reason: string }>;
}

interface FileOnDisk {
  path: string;
  size: number;
  mtime: number;
}

/** A local full-text index of the documents in the granted folders, updated before each search. */
export class DocumentIndex {
  private folders: string[];
  private extractor: Extractor;
  private db: DatabaseSync;
  private syncing?: Promise<void>;
  private stopped = false;
  private waiting: string[] = [];
  private onlineOnly: FileOnDisk[] = [];
  /** Files another program has locked, or that vanished. Tried again on the next sync. */
  private locked = new Set<string>();

  constructor(folders: string[], extractor: Extractor, file = INDEX_FILE) {
    this.folders = folders;
    this.extractor = extractor;
    this.db = openIndex(file);
    // A folder that is no longer granted must not turn up in results, not even before the first sync.
    for (const { id, path: p } of this.knownFiles()) {
      if (!folders.some((root) => isInside(root, p))) this.remove(id);
    }
  }

  /** Bring the index up to date. Calls made while it runs share the same run. */
  sync(): Promise<void> {
    this.syncing ??= this.update()
      .catch((err) => {
        if (!this.stopped) audit("error", { where: "document_index", message: String(err) });
      })
      .finally(() => (this.syncing = undefined));
    return this.syncing;
  }

  private async update(): Promise<void> {
    const started = Date.now();
    const files = new Map<string, FileOnDisk>();
    const onlineOnly: FileOnDisk[] = [];
    for (const folder of this.folders) await this.scan(folder, files, onlineOnly);
    if (this.stopped) return;

    const known = new Map(this.knownFiles().map((f) => [f.path, f]));
    const isIndexed = (f: FileOnDisk) => {
      const old = known.get(f.path);
      return old !== undefined && old.size === f.size && old.mtime === f.mtime;
    };
    // OneDrive can move a file online-only after it was indexed. Its text is still right.
    for (const f of onlineOnly.filter(isIndexed)) files.set(f.path, f);
    this.onlineOnly = onlineOnly.filter((f) => !isIndexed(f));

    let removed = 0;
    for (const { id, path: p } of known.values()) {
      if (files.has(p)) continue;
      this.remove(id);
      removed++;
    }

    const changed = [...files.values()].filter((f) => !isIndexed(f));
    changed.sort((a, b) => b.mtime - a.mtime); // recent files are the likeliest to be asked about
    this.waiting = changed.map((f) => f.path);
    this.locked.clear();

    let unreadable = 0;
    for (const file of changed) {
      try {
        this.store(file, await this.extractor.extract(file.path));
      } catch (err) {
        if (this.stopped) return;
        unreadable++;
        if (err instanceof DocumentError) this.store(file, err);
        else this.locked.add(file.path);
      }
      if (this.stopped) return;
      this.waiting.shift();
    }
    if (changed.length > 0 || removed > 0) {
      audit("document_index", { action: "updated", indexed: changed.length - unreadable, unreadable, removed, ms: Date.now() - started });
    }
  }

  /** Collect the documents in a folder. Links and hidden or program folders are skipped. */
  private async scan(folder: string, files: Map<string, FileOnDisk>, onlineOnly: FileOnDisk[]): Promise<void> {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(folder, { withFileTypes: true });
    } catch {
      return; // no permission, or just deleted
    }
    for (const entry of entries) {
      if (this.stopped) return;
      if (/^(\.|~\$|\$)/.test(entry.name) || entry.name === "node_modules") continue; // ~$ is Office's lock file
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        await this.scan(full, files, onlineOnly);
        continue;
      }
      const extension = path.extname(entry.name).toLowerCase();
      if (![PARSED_EXTENSIONS, OLD_OFFICE_EXTENSIONS, TEXT_EXTENSIONS].some((set) => set.has(extension))) continue;
      const stat = await fs.promises.lstat(full).catch(() => undefined);
      if (!stat?.isFile()) continue; // includes links, which could lead outside the granted folders
      // Takes up no disk space although it isn't tiny (Windows keeps tiny files elsewhere).
      const file = { path: full, size: stat.size, mtime: stat.mtimeMs };
      if (stat.blocks === 0 && stat.size > 4096) onlineOnly.push(file);
      else files.set(full, file);
    }
  }

  private knownFiles(): Array<FileOnDisk & { id: number }> {
    return this.db.prepare("SELECT id, path, size, mtime FROM files").all() as unknown as Array<FileOnDisk & { id: number }>;
  }

  private store(file: FileOnDisk, content: ExtractedDocument | DocumentError): void {
    this.transaction(() => {
      const old = this.db.prepare("SELECT id FROM files WHERE path = ?").get(file.path) as { id: number } | undefined;
      if (old) this.deleteRows(old.id);
      const failed = content instanceof DocumentError;
      const { lastInsertRowid: fileId } = this.db
        .prepare("INSERT INTO files (path, size, mtime, readable, note) VALUES (?, ?, ?, ?, ?)")
        .run(file.path, file.size, file.mtime, failed ? 0 : 1, failed ? content.message : content.notes.join(" "));
      if (failed) return;

      const addPassage = this.db.prepare("INSERT INTO passages (file_id, start) VALUES (?, ?)");
      const addText = this.db.prepare("INSERT INTO search (rowid, name, label, body) VALUES (?, ?, ?, ?)");
      for (const { start, label, text } of splitPassages(content)) {
        const { lastInsertRowid } = addPassage.run(fileId, start);
        addText.run(lastInsertRowid, path.basename(file.path), label, text);
      }
    });
  }

  private remove(fileId: number): void {
    this.transaction(() => this.deleteRows(fileId));
  }

  private deleteRows(fileId: number): void {
    this.db.prepare("DELETE FROM search WHERE rowid IN (SELECT id FROM passages WHERE file_id = ?)").run(fileId);
    this.db.prepare("DELETE FROM passages WHERE file_id = ?").run(fileId);
    this.db.prepare("DELETE FROM files WHERE id = ?").run(fileId);
  }

  private transaction(work: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      work();
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** The best passages for a query. `within` limits the search to one folder or file (a real path). */
  async search(query: string, within?: string, waitMs = SYNC_WAIT_MS): Promise<SearchResponse> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.sync(), new Promise((resolve) => (timer = setTimeout(resolve, waitMs)))]);
    clearTimeout(timer);

    const inScope = (p: string) => within === undefined || isInside(within, p);
    const files = (this.db.prepare("SELECT path, readable, note FROM files").all() as Array<{ path: string; readable: number; note: string }>)
      .filter((f) => inScope(f.path));

    const match = toMatchExpression(query);
    const found = match
      ? (this.db
          .prepare(
            `SELECT files.path, files.note, search.label, search.body AS text, passages.start
             FROM search JOIN passages ON passages.id = search.rowid JOIN files ON files.id = passages.file_id
             WHERE search MATCH ? ORDER BY search.rank`,
          )
          .iterate(match) as Iterable<unknown> as Iterable<SearchResult>)
      : [];

    const results: SearchResult[] = [];
    const perFile = new Map<string, number>();
    const maxPerFile = files.length === 1 ? MAX_RESULTS : MAX_RESULTS_PER_FILE;
    for (const result of found) {
      const count = perFile.get(result.path) ?? 0;
      if (count >= maxPerFile || !inScope(result.path)) continue;
      perFile.set(result.path, count + 1);
      results.push({ ...result });
      if (results.length === MAX_RESULTS) break;
    }

    return {
      results,
      searched: files.filter((f) => f.readable).length,
      waiting: this.waiting.filter(inScope).length,
      onlineOnly: this.onlineOnly.filter((f) => inScope(f.path)).length,
      unreadable: [
        ...files.filter((f) => !f.readable).map((f) => ({ path: f.path, reason: f.note })),
        ...[...this.locked].filter(inScope).map((p) => ({ path: p, reason: "It can't be opened right now. Another program may be using it." })),
      ],
    };
  }

  async close(): Promise<void> {
    this.stopped = true;
    this.extractor.stop();
    await this.syncing;
    this.db.close();
  }
}

/** Any of the words, best matches first. Words in double quotes must appear together. */
function toMatchExpression(query: string): string {
  const terms = [...query.matchAll(/"([^"]+)"|[\p{L}\p{N}\p{M}]+/gu)]
    .map((m) => (m[1] ?? m[0]).match(/[\p{L}\p{N}\p{M}]+/gu)?.join(" ") ?? "")
    .filter(Boolean);
  const useful = terms.filter((t) => !STOP_WORDS.has(t.toLowerCase()));
  return [...new Set(useful.length > 0 ? useful : terms)].map((t) => `"${t}"`).join(" OR ");
}

/** Open the index, or start a new one if it is damaged or from another version. It only holds copies. */
function openIndex(file: string): DatabaseSync {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const attempt of [1, 2]) {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(file);
      db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA secure_delete = ON;");
      const { user_version: version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
      if (version === VERSION) return db;
      if (version === 0) {
        db.exec(`BEGIN; ${SCHEMA} COMMIT;`);
        return db;
      }
    } catch (err) {
      if (attempt === 2) throw err;
    }
    db?.close();
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(file + suffix, { force: true });
  }
  throw new Error("The document index could not be created.");
}
