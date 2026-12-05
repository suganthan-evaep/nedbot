/**
 * Provider-neutral types. The agent loop only speaks these; each provider
 * (Gemini today, Claude later) translates to and from its own SDK format.
 */

export interface JsonSchemaProperty {
  type: "string" | "number" | "integer" | "boolean";
  description: string;
}

export interface JsonSchemaObject {
  type: "object";
  properties: Record<string, JsonSchemaProperty>;
  required?: string[];
}

/** A tool as the model sees it: no risk label, no implementation. */
export interface ToolSpec {
  name: string;
  description: string;
  parameters: JsonSchemaObject;
}

/** A tool call the model PROPOSES. The orchestrator decides whether it runs. */
export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ToolResult {
  callId: string;
  name: string;
  output: string;
  isError: boolean;
}

export type Message =
  | { role: "user"; text: string }
  | {
      role: "assistant";
      text: string;
      toolCalls: ToolCall[];
      /**
       * The provider's original message, replayed as-is on the next turn.
       * Some providers need this (e.g. Gemini thought signatures).
       */
      raw?: unknown;
    }
  | { role: "tool"; results: ToolResult[] };

export interface LLMResponse {
  text: string;
  toolCalls: ToolCall[];
  raw?: unknown;
}

export interface LLMProvider {
  readonly name: string;
  generate(input: { system: string; messages: Message[]; tools: ToolSpec[] }): Promise<LLMResponse>;
}
