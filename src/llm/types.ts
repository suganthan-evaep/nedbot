/**
 * Provider-neutral types. The agent loop only speaks these; the provider
 * (src/llm/anthropic.ts) translates to and from its own SDK format.
 */

export interface JsonSchemaProperty {
  type?: "string" | "number" | "integer" | "boolean" | "array" | "object";
  description?: string;
  /** Other JSON Schema keywords (enum, items, ...) are passed through to the model as-is. */
  [keyword: string]: unknown;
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

/** A picture, already prepared for the model (see src/images/prepare.ts). */
export interface ImagePart {
  mediaType: "image/jpeg" | "image/png";
  /** The file, base64-encoded. */
  data: string;
}

export interface ToolResult {
  callId: string;
  name: string;
  output: string;
  /** Pictures that go with the output. They count as untrusted content. */
  images?: ImagePart[];
  isError: boolean;
}

export type Message =
  | { role: "user"; text: string; images?: ImagePart[] }
  | {
      role: "assistant";
      text: string;
      toolCalls: ToolCall[];
      /**
       * The provider's original message, replayed as-is on the next turn.
       * Claude needs this so its thinking blocks are replayed unchanged.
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
