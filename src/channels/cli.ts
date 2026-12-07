import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { formatApproval, type ApprovalDecision, type ApprovalRequest, type Channel, type IncomingMessage } from "./types.ts";

export class CliChannel implements Channel {
  readonly name = "cli";
  private rl = readline.createInterface({ input: stdin, output: stdout });
  /** Resolves when input ends (Ctrl+C, Ctrl+D, end of piped input). A pending question() never settles then. */
  private closed = new Promise<null>((resolve) => this.rl.once("close", () => resolve(null)));

  /** Ask a question; null if the input closed instead. */
  private ask(prompt: string): Promise<string | null> {
    return Promise.race([this.rl.question(prompt).catch(() => null), this.closed]);
  }

  constructor() {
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
    while (true) {
      const raw = await this.ask("Approve this exact call? [y/n] ");
      if (raw === null) return "deny"; // input closed while waiting
      const answer = raw.trim().toLowerCase();
      if (answer === "y" || answer === "yes") return "approve";
      if (answer === "n" || answer === "no") return "deny";
    }
  }
}
