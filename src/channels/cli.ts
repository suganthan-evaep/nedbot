import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { formatApproval, type ApprovalDecision, type ApprovalRequest, type Channel, type IncomingMessage } from "./types.ts";

export class CliChannel implements Channel {
  readonly name = "cli";
  private rl = readline.createInterface({ input: stdin, output: stdout });

  constructor() {
    this.rl.on("SIGINT", () => {
      console.log("\nBye.");
      process.exit(0);
    });
  }

  async receive(handler: (message: IncomingMessage) => Promise<void>): Promise<void> {
    console.log('Assistant ready. Type a request, or "exit" to quit.');
    while (true) {
      let line: string;
      try {
        line = (await this.rl.question("\nyou> ")).trim();
      } catch {
        break; // input closed (e.g. Ctrl+D / end of piped input)
      }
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
      const answer = (await this.rl.question("Approve this exact call? [y/n] ")).trim().toLowerCase();
      if (answer === "y" || answer === "yes") return "approve";
      if (answer === "n" || answer === "no") return "deny";
    }
  }
}
