import { fork, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { PROJECT_ROOT } from "../config.ts";
import { readText } from "./text.ts";
import { DocumentError, OLD_OFFICE_EXTENSIONS, PARSED_EXTENSIONS, type ExtractedDocument } from "./types.ts";
import type { ParseRequest, ParseResponse } from "./worker.ts";

const MAX_DOCUMENT_BYTES = 50_000_000;
const MAX_TEXT_BYTES = 10_000_000;
const PARSE_TIMEOUT_MS = 60_000;
/** The process is stopped when it hasn't been used for this long, to free its memory. */
const IDLE_MS = 30_000;

/** Node's permission system: the process may read its own code and nothing else. */
const WORKER_FLAGS = [
  "--permission",
  ...["src", "node_modules", "package.json"].map((p) => `--allow-fs-read=${path.join(PROJECT_ROOT, p)}`),
  "--max-old-space-size=1024",
  "--no-warnings",
];

/** Only what Node needs on Windows: our own secrets (API keys, bot token) never reach the process. */
const workerEnv = (): NodeJS.ProcessEnv => ({ SystemRoot: process.env.SystemRoot });

/** Reads files into text. PDF, Word and Excel are parsed in a separate process, one at a time. */
export class Extractor {
  private child?: ChildProcess;
  private queue: Promise<unknown> = Promise.resolve();
  private idle?: NodeJS.Timeout;
  private timeoutMs: number;

  constructor(timeoutMs = PARSE_TIMEOUT_MS) {
    this.timeoutMs = timeoutMs;
  }

  /** Throws a DocumentError if the file can't be turned into text. File system errors pass through. */
  async extract(file: string): Promise<ExtractedDocument> {
    const extension = path.extname(file).toLowerCase();
    if (OLD_OFFICE_EXTENSIONS.has(extension)) {
      throw new DocumentError(`It is in the old ${extension} format. Save it as ${extension}x to make it readable.`);
    }
    const parsed = PARSED_EXTENSIONS.has(extension);
    const limit = parsed ? MAX_DOCUMENT_BYTES : MAX_TEXT_BYTES;
    const { size } = await fs.stat(file);
    if (size > limit) throw new DocumentError(`It is too large (${size} bytes, limit ${limit}).`);

    const bytes = await fs.readFile(file);
    if (!parsed) return readText(bytes, extension);

    const result = this.queue.then(() => this.parse({ bytes, extension }));
    this.queue = result.catch(() => {});
    return result;
  }

  private parse(request: ParseRequest): Promise<ExtractedDocument> {
    clearTimeout(this.idle);
    const child = (this.child ??= this.launch());

    return new Promise((resolve, reject) => {
      const finish = (settle: () => void) => {
        clearTimeout(timer);
        child.off("message", onMessage);
        child.off("exit", onExit);
        settle();
      };
      /** The process is stuck or broken: the next file gets a new one. */
      const giveUp = (reason: string) => {
        if (this.child === child) this.child = undefined;
        child.kill();
        finish(() => reject(new DocumentError(reason)));
      };
      const onExit = () => giveUp("Reading it failed: the file may be damaged or too complex.");
      const onMessage = (response: ParseResponse) =>
        finish(() => {
          this.idle = setTimeout(() => this.stop(), IDLE_MS).unref();
          if ("error" in response) reject(new DocumentError(response.error));
          else resolve(response.document);
        });
      const timer = setTimeout(() => giveUp("Reading it took too long."), this.timeoutMs);
      child.on("exit", onExit);
      child.on("message", onMessage);
      child.send(request, (err) => err && giveUp("Reading it failed."));
    });
  }

  private launch(): ChildProcess {
    const child = fork(path.join(import.meta.dirname, "worker.ts"), [], {
      execArgv: WORKER_FLAGS,
      env: workerEnv(),
      serialization: "advanced", // sends the bytes as they are
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    child.on("error", () => {}); // `exit` or the send callback reports it
    child.once("exit", () => {
      if (this.child === child) this.child = undefined; // it died between two files
    });
    return child;
  }

  stop(): void {
    clearTimeout(this.idle);
    this.child?.kill();
    this.child = undefined;
  }
}
