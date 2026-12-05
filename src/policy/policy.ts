import { randomUUID } from "node:crypto";
import { audit, redact } from "../audit/log.ts";
import type { Channel, ApprovalDecision } from "../channels/types.ts";
import type { ToolCall, ToolResult } from "../llm/types.ts";
import { ToolError, validateArgs, type ToolArgs, type ToolRegistry } from "../tools/registry.ts";

/** Above this, arguments can't be shown in full in an approval prompt, so the call is refused. */
const MAX_APPROVAL_ARGS_CHARS = 3000;

export interface PolicyContext {
  requestId: string;
  conversationId: string;
  channel: Channel;
  registry: ToolRegistry;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

/**
 * The single gate between the model and the tools.
 *
 * - `read` tools run straight away.
 * - Everything else (`write`, `send`, `delete`) needs approval through the active channel.
 * - The approved arguments are a frozen copy: exactly what the user saw is what runs,
 *   and the approval is used for this one call only (never cached or reused).
 */
export async function executeToolCall(call: ToolCall, ctx: PolicyContext): Promise<ToolResult> {
  const { requestId } = ctx;
  const fail = (output: string): ToolResult => ({ callId: call.id, name: call.name, output, isError: true });

  audit("tool_proposed", { requestId, callId: call.id, tool: call.name, args: call.args });

  const tool = ctx.registry.get(call.name);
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

  if (tool.risk === "read") {
    audit("policy_decision", { requestId, callId: call.id, tool: tool.name, risk: tool.risk, decision: "allow", reason: "read_only" });
  } else {
    if (JSON.stringify(args).length > MAX_APPROVAL_ARGS_CHARS) {
      audit("policy_decision", { requestId, callId: call.id, decision: "deny", reason: "args_too_long_to_review" });
      return fail("Arguments are too long to show the user for approval. Split the work into smaller calls.");
    }

    audit("policy_decision", { requestId, callId: call.id, tool: tool.name, risk: tool.risk, decision: "needs_approval" });

    const approvalId = randomUUID();
    let decision: ApprovalDecision;
    try {
      decision = await ctx.channel.requestApproval(ctx.conversationId, {
        id: approvalId,
        toolName: tool.name,
        risk: tool.risk,
        args,
      });
    } catch (err) {
      decision = "deny";
      audit("error", { requestId, callId: call.id, where: "approval", message: String(err) });
    }
    audit("approval_result", { requestId, callId: call.id, approvalId, decision });

    if (decision !== "approve") return fail("The user denied this tool call. Do not retry it unless the user asks.");
  }

  let result: ToolResult;
  try {
    const output = await tool.run(args);
    result = { callId: call.id, name: tool.name, output: redact(output), isError: false };
  } catch (err) {
    const message = err instanceof ToolError ? err.message : `Tool failed: ${err instanceof Error ? err.message : String(err)}`;
    result = fail(redact(message));
  }

  audit("tool_output", { requestId, callId: call.id, tool: tool.name, isError: result.isError, output: result.output });
  return result;
}
