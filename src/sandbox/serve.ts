import { DocumentError } from "../documents/types.ts";

export type ParserResponse<Result> = { result: Result } | { error: string };

/**
 * The other side of ParserProcess, called by the script it starts. That process gets the file's
 * bytes in a message. It can't write files, start programs or read anything but its own code,
 * and it has none of the assistant's keys.
 */
export function serve<Request, Result>(parse: (request: Request) => Promise<Result>): void {
  process.on("message", async (request: Request) => {
    let response: ParserResponse<Result>;
    try {
      response = { result: await parse(request) };
    } catch (err) {
      response = { error: err instanceof DocumentError ? err.message : "It is damaged or in a form that can't be read." };
    }
    process.send!(response);
  });

  // The assistant is gone.
  process.on("disconnect", () => process.exit());
}
