import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { formatApproval, type ApprovalDecision, type ApprovalRequest, type Channel, type IncomingMessage } from "./types.ts";

export class CliChannel implements Channel {
  readonly name = "cli";
  private rl: readline.Interface;
  /** Resolves when input ends (Ctrl+C, Ctrl+D, end of piped input). A pending question() never settles then. */
  private closed: Promise<null>;

  /** Ask a question; null if the input closed or `signal` stopped the question instead. */
  private ask(prompt: string, signal?: AbortSignal): Promise<string | null> {
    return Promise.race([this.rl.question(prompt, { signal }).catch(() => null), this.closed]);
  }

  /** The streams can be replaced in tests. */
  constructor(input: NodeJS.ReadableStream = stdin, output: NodeJS.WritableStream = stdout, terminal?: boolean) {
    this.rl = readline.createInterface({ input, output, terminal });
    this.closed = new Promise((resolve) => this.rl.once("close", () => resolve(null)));
    // Ctrl+C closes the input; receive() then returns and the app shuts down cleanly
    // (closing the MCP servers and the browser) instead of exiting on the spot.
    this.rl.on("SIGINT", () => {
      console.log("\nBye.");
      this.rl.close();
    });
  }

  async receive(handler: (message: IncomingMessage) => Promise<void>): Promise<void> {
    console.log('Assistant ready. Type a request, or "exit" to quit.');
    while (true) {
      const answer = await this.ask("\nyou> ");
      if (answer === null) break; // input closed: Ctrl+C, Ctrl+D or end of piped input
      const line = answer.trim();
      if (!line) continue;
      if (line === "exit" || line === "quit") break;
      console.log("…thinking");
      await handler({ conversationId: "cli", text: line });
    }
    this.rl.close();
  }

  async sendReply(_conversationId: string, text: string): Promise<void> {
    console.log(`\nassistant> ${text}`);
  }

  async requestApproval(_conversationId: string, request: ApprovalRequest): Promise<ApprovalDecision> {
    console.log(`\n${formatApproval(request)}`);
    // Drop anything typed before this prompt appeared, so it can't count as the answer.
    // Key presses only exist in a real terminal, not with piped input.
    if (this.rl.terminal) {
      this.rl.write(null, { ctrl: true, name: "e" }); // go to the end of the line
      this.rl.write(null, { ctrl: true, name: "u" }); // and clear it
    }

    const expiry = new AbortController();
    const timer = setTimeout(() => expiry.abort(), Math.max(0, request.expiresAt - Date.now()));
    try {
      while (true) {
        const raw = await this.ask("Approve this exact call? [y/n] ", expiry.signal);
        if (expiry.signal.aborted) {
          console.log("\nNo answer in time, so this call will not run.");
          return "expired";
        }
        if (raw === null) return "deny"; // input closed while waiting
        const answer = raw.trim().toLowerCase();
        if (answer === "y" || answer === "yes") return "approve";
        if (answer === "n" || answer === "no") return "deny";
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
