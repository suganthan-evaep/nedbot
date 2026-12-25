import { randomUUID } from "node:crypto";
import { audit, omitted, redact } from "../audit/log.ts";
import { formatApproval, type ApprovalDecision, type ApprovalRequest, type Channel } from "../channels/types.ts";
import type { ImagePart, ToolCall, ToolResult } from "../llm/types.ts";
import { OutcomeUnknownError, ToolError, validateArgs, type PreparedCall, type Tool, type ToolArgs, type ToolRegistry } from "../tools/registry.ts";

/**
 * Longest approval prompt. A longer one can't be shown in full in one Telegram message
 * (limit 4096, and the result is added to it afterwards), so the call is refused.
 */
const MAX_PROMPT_CHARS = 3800;

const APPROVAL_MINUTES = 5;

/** After this many calls the user didn't approve, nothing more is asked until their next message. */
const MAX_REFUSALS = 2;

/** Safety state of one conversation. Kept until the app restarts. */
export interface ConversationState {
  /** True once a private tool (mail, calendar, chats, documents, pictures) has returned content, or the user has sent a picture. */
  sawPrivate: boolean;
  /** True once a tool has returned data from this computer (files, command output). */
  sawLocalData: boolean;
}

/** What happened to the calls that needed approval, for one user request. */
export class RequestState {
  /** Calls that must not be asked again, with what to tell the model. */
  readonly settled = new Map<string, string>();
  refusals = 0;
  /** Approved calls that were started. */
  readonly started: Array<{ tool: string; args: unknown; outcome: "done" | "failed" | "unknown" }> = [];
}

export interface PolicyContext {
  state: ConversationState;
  request: RequestState;
  requestId: string;
  conversationId: string;
  channel: Channel;
  registry: ToolRegistry;
}

/** Arguments as they may be logged. Private tools' arguments (search text, ids) are left out. */
export function loggableArgs(tool: Tool | undefined, args: Record<string, unknown>): unknown {
  if (tool?.private) return omitted(JSON.stringify(args));
  return tool?.displayArgs?.(args) ?? args;
}

/** Pictures as they may be logged: how many and how large, never what is in them. */
export function loggableImages(images: ImagePart[]): unknown {
  return images.map(({ mediaType, data }) => ({ mediaType, bytes: Buffer.byteLength(data, "base64") }));
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

/** Identifies a call by its tool and arguments, whatever order the arguments are in. */
function callKey(tool: Tool, args: ToolArgs): string {
  const sorted = (_key: string, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v;
  return `${tool.name} ${JSON.stringify(args, sorted)}`;
}

/** What the model is told when a call wasn't approved. */
const NOT_APPROVED: Record<Exclude<ApprovalDecision, "approve"> | "undelivered", string> = {
  deny: "The user denied this tool call. Do not retry it unless the user asks.",
  expired: `The user didn't answer the approval request within ${APPROVAL_MINUTES} minutes, so this call did not run. Tell them; do not retry it unless they ask.`,
  undelivered: "The approval request could not be shown to the user, so this call did not run. Tell them; do not retry it unless they ask.",
};

/**
 * The single gate between the model and the tools.
 *
 * - `read` tools run straight away.
 * - An `outbound` read tool needs approval once the conversation holds private content or local data.
 * - `blocked` tools, and calls a tool refuses, never run.
 * - Everything else (`write`, `send`, `delete`, `interact`) needs approval through the active channel.
 * - The approved arguments are a frozen copy: exactly what the user saw is what runs,
 *   and the approval is used for this one call only (never cached or reused).
 * - A tool that can `prepare` says exactly what the call will do; that is what the user approves and what runs.
 * - An approval counts only until it expires, whichever channel it came through.
 * - A call that wasn't approved, or whose outcome is unknown, isn't asked again in the same request.
 */
export async function executeToolCall(call: ToolCall, ctx: PolicyContext): Promise<ToolResult> {
  const { requestId } = ctx;
  const fail = (output: string): ToolResult => ({ callId: call.id, name: call.name, output, isError: true });

  const tool = ctx.registry.get(call.name);
  const context = tool?.auditContext?.(call.args) ?? {};
  audit("tool_proposed", { requestId, callId: call.id, tool: call.name, args: loggableArgs(tool, call.args), ...context });

  if (!tool) {
    audit("policy_decision", { requestId, callId: call.id, decision: "deny", reason: "unknown_tool" });
    return fail(`Unknown tool "${call.name}".`);
  }

  const invalid = validateArgs(tool.parameters, call.args);
  if (invalid) {
    audit("policy_decision", { requestId, callId: call.id, decision: "deny", reason: "invalid_args", detail: invalid });
    return fail(`Invalid arguments: ${invalid}`);
  }

  // Snapshot the arguments. This exact object is shown for approval and passed to the tool.
  const args: ToolArgs = deepFreeze(structuredClone(call.args));

  const baseRisk = tool.riskFor?.(args) ?? tool.risk;
  const mayLeak = baseRisk === "read" && tool.outbound === true && (ctx.state.sawPrivate || ctx.state.sawLocalData);
  const risk = mayLeak ? "interact" : baseRisk;
  const deny = (reason: string, output: string): ToolResult => {
    audit("policy_decision", { requestId, callId: call.id, tool: tool.name, risk, decision: "deny", reason, ...context });
    return fail(output);
  };

  if (risk === "blocked") {
    return deny("blocked", "This tool is blocked by the local policy. Do not try to work around it; tell the user if you can't finish without it.");
  }
  const refusal = tool.refuse?.(args);
  if (refusal) return deny("refused_by_tool", refusal);

  const needsApproval = risk !== "read";
  const key = callKey(tool, args);
  let started: RequestState["started"][number] | undefined;
  let prepared: PreparedCall | undefined;

  if (!needsApproval) {
    audit("policy_decision", { requestId, callId: call.id, tool: tool.name, risk, decision: "allow", reason: "read_only", ...context });
  } else {
    const settled = ctx.request.settled.get(key);
    if (settled) return deny("already_settled", settled);
    if (ctx.request.refusals >= MAX_REFUSALS) {
      return deny(
        "too_many_refusals",
        `This call did not run: ${MAX_REFUSALS} calls in this request were not approved, so nothing more will be asked until the user's next message. Stop and tell them.`,
      );
    }

    try {
      prepared = await tool.prepare?.(args);
    } catch (err) {
      return deny("cannot_prepare", redact(err instanceof Error ? err.message : String(err)));
    }

    const approval: ApprovalRequest = {
      id: randomUUID(),
      toolName: tool.name,
      risk,
      args: tool.displayArgs?.(args) ?? args,
      details: [
        ...(mayLeak
          ? ["Why: this chat has read your files, mail, calendar, chats or pictures. Check that the address doesn't contain any of it."]
          : []),
        ...(tool.approvalDetails?.(args) ?? []),
      ],
      preview: prepared?.preview,
      expiresAt: Math.min(Date.now() + APPROVAL_MINUTES * 60_000, prepared?.expiresAt ?? Infinity),
    };
    if (formatApproval(approval).length > MAX_PROMPT_CHARS) {
      return deny("args_too_long_to_review", "This call is too long to show the user in full for approval, so it did not run. Split the work into smaller calls.");
    }

    audit("policy_decision", { requestId, callId: call.id, tool: tool.name, risk, decision: "needs_approval", ...(mayLeak ? { reason: "may_leak_data" } : {}), ...(prepared ? { recipients: prepared.recipients } : {}), ...context });

    let decision: ApprovalDecision | "undelivered";
    try {
      decision = await ctx.channel.requestApproval(ctx.conversationId, approval);
      // Channels run their own timer, but it can fire late (e.g. after the laptop slept).
      if (decision === "approve" && Date.now() >= approval.expiresAt) decision = "expired";
    } catch (err) {
      decision = "undelivered";
      audit("error", { requestId, callId: call.id, where: "approval", message: String(err) });
    }
    audit("approval_result", { requestId, callId: call.id, approvalId: approval.id, decision });

    if (decision !== "approve") {
      ctx.request.refusals++;
      ctx.request.settled.set(key, NOT_APPROVED[decision]);
      return fail(NOT_APPROVED[decision]);
    }
    // Recorded before the call: if anything goes wrong from here on, it may have taken effect.
    started = { tool: tool.name, args: approval.args, outcome: "unknown" };
    ctx.request.started.push(started);
  }

  let result: ToolResult;
  try {
    const output = await (prepared ? prepared.run() : tool.run(args));
    if (tool.private) ctx.state.sawPrivate = true;
    if (tool.localData) ctx.state.sawLocalData = true;
    if (started) started.outcome = "done";
    const { text, images } = typeof output === "string" ? { text: output } : output;
    result = { callId: call.id, name: tool.name, output: redact(text), ...(images?.length ? { images } : {}), isError: false };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (started && err instanceof OutcomeUnknownError) {
      const unknown = `Outcome unknown: ${message} This call may have taken effect. Do not repeat it. Tell the user to check whether it went through before trying again.`;
      ctx.request.settled.set(key, redact(unknown));
      result = fail(redact(unknown));
    } else {
      if (started) started.outcome = "failed";
      result = fail(redact(err instanceof ToolError ? message : `Tool failed: ${message}`));
    }
  }

  audit("tool_output", {
    requestId,
    callId: call.id,
    tool: tool.name,
    isError: result.isError,
    output: tool.private ? omitted(result.output) : result.output,
    ...(result.images ? { images: loggableImages(result.images) } : {}),
  });
  return result;
}
