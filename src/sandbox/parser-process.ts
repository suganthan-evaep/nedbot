import { fork, type ChildProcess } from "node:child_process";
import path from "node:path";
import { PROJECT_ROOT } from "../config.ts";
import { DocumentError } from "../documents/types.ts";
import type { ParserResponse } from "./serve.ts";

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

/**
 * A separate, locked-down process that opens files other people may have made, one at a time.
 * It gets a file's bytes in a message and answers with the result (see serve.ts).
 */
export class ParserProcess<Request, Result> {
  private child?: ChildProcess;
  private queue: Promise<unknown> = Promise.resolve();
  private idle?: NodeJS.Timeout;
  private script: string;
  private timeoutMs: number;

  constructor(script: string, timeoutMs = PARSE_TIMEOUT_MS) {
    this.script = script;
    this.timeoutMs = timeoutMs;
  }

  /** Throws a DocumentError if the file can't be read. */
  protected parse(request: Request): Promise<Result> {
    const result = this.queue.then(() => this.run(request));
    this.queue = result.catch(() => {});
    return result;
  }

  private run(request: Request): Promise<Result> {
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
      const onMessage = (response: ParserResponse<Result>) =>
        finish(() => {
          this.idle = setTimeout(() => this.stop(), IDLE_MS).unref();
          if ("error" in response) reject(new DocumentError(response.error));
          else resolve(response.result);
        });
      const timer = setTimeout(() => giveUp("Reading it took too long."), this.timeoutMs);
      child.on("exit", onExit);
      child.on("message", onMessage);
      child.send(request as object, (err) => err && giveUp("Reading it failed."));
    });
  }

  private launch(): ChildProcess {
    const child = fork(this.script, [], {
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
