import type { RiskLabel } from "../tools/registry.ts";

export interface IncomingMessage {
  /** Identifies the conversation (CLI: "cli", Telegram: the chat ID). */
  conversationId: string;
  text: string;
}

export interface ApprovalRequest {
  /** Unique per proposed call. An approval is valid for this one call only. */
  id: string;
  toolName: string;
  risk: RiskLabel;
  /** The call's arguments for display (secrets such as passwords masked). */
  args: Readonly<Record<string, unknown>>;
  /** Extra context lines, e.g. the page URL and the element for browser tools. */
  details?: string[];
  /** When the request stops being valid (epoch milliseconds). No answer by then means "expired". */
  expiresAt: number;
}

export type ApprovalDecision = "approve" | "deny" | "expired";

export interface Channel {
  readonly name: string;
  /** Start receiving messages and pass each one to `handler`. Resolves when the channel stops. */
  receive(handler: (message: IncomingMessage) => Promise<void>): Promise<void>;
  sendReply(conversationId: string, text: string): Promise<void>;
  /** Show the exact tool call and wait for the user's answer. */
  requestApproval(conversationId: string, request: ApprovalRequest): Promise<ApprovalDecision>;
}

/**
 * Show line breaks, invisible characters and text-direction marks as codes, so text written by the
 * model or a web page can't add lines to the prompt or make it read differently from what will run.
 */
function plain(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (c) =>
    c === "\n" ? "\\n" : `\\u${c.codePointAt(0)!.toString(16).padStart(4, "0")}`,
  );
}

/** The text every channel shows when asking for approval: the exact tool and arguments. */
export function formatApproval(request: ApprovalRequest): string {
  return [
    `Approval needed (risk: ${request.risk})`,
    `Tool: ${request.toolName}`,
    ...(request.details ?? []).map(plain),
    `Arguments:`,
    // JSON already shows line breaks inside values as \n; the ones left are its own layout.
    ...JSON.stringify(request.args, null, 2).split("\n").map(plain),
  ].join("\n");
}
