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
}

export type ApprovalDecision = "approve" | "deny";

export interface Channel {
  readonly name: string;
  /** Start receiving messages and pass each one to `handler`. Resolves when the channel stops. */
  receive(handler: (message: IncomingMessage) => Promise<void>): Promise<void>;
  sendReply(conversationId: string, text: string): Promise<void>;
  /** Show the exact tool call and wait for the user's answer. */
  requestApproval(conversationId: string, request: ApprovalRequest): Promise<ApprovalDecision>;
}

/** The text every channel shows when asking for approval: the exact tool and arguments. */
export function formatApproval(request: ApprovalRequest): string {
  return [
    `Approval needed (risk: ${request.risk})`,
    `Tool: ${request.toolName}`,
    ...(request.details ?? []),
    `Arguments:`,
    JSON.stringify(request.args, null, 2),
  ].join("\n");
}
