import Anthropic from "@anthropic-ai/sdk";
import { audit } from "../audit/log.ts";
import type { ImagePart, LLMProvider, LLMResponse, Message, ToolCall, ToolResult, ToolSpec } from "./types.ts";

type MessageParam = Anthropic.Beta.BetaMessageParam;
type ContentBlock = Anthropic.Beta.BetaContentBlock;
type ToolDef = Anthropic.Beta.BetaTool;

export interface AnthropicSettings {
  apiKey: string;
  model: string;
  maxTokens: number;
}

/** How often the SDK retries 429 / 529 / 5xx / network errors, with exponential backoff. */
const MAX_RETRIES = 4;

const BETAS: Anthropic.Beta.AnthropicBeta[] = [
  // Lets us ask the API to drop (not reject) thinking blocks whose earlier
  // history changed, e.g. when old turns are trimmed or the date in the system prompt rolls over.
  "thinking-binding-controls-2026-08-01",
  // On a safety-classifier refusal, re-run the request on a fallback model.
  "server-side-fallback-2026-07-01",
];

export class AnthropicProvider implements LLMProvider {
  readonly name: string;
  private client: Anthropic;
  private model: string;
  private maxTokens: number;

  constructor(settings: AnthropicSettings) {
    this.client = new Anthropic({ apiKey: settings.apiKey, maxRetries: MAX_RETRIES });
    this.model = settings.model;
    this.maxTokens = settings.maxTokens;
    this.name = `anthropic (${settings.model})`;
  }

  async generate(input: { system: string; messages: Message[]; tools: ToolSpec[] }): Promise<LLMResponse> {
    let response: Anthropic.Beta.BetaMessage;
    let requestId: string | null | undefined;
    try {
      ({ data: response, request_id: requestId } = await this.client.beta.messages.create({
        model: this.model,
        max_tokens: this.maxTokens,
        betas: BETAS,
        fallbacks: "default",
        thinking: { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } },
        // Breakpoints: tools (rendered first), system prompt, and the latest message.
        cache_control: { type: "ephemeral" },
        system: [{ type: "text", text: input.system, cache_control: { type: "ephemeral" } }],
        tools: toAnthropicTools(input.tools),
        messages: input.messages.map(toAnthropicMessage),
      }).withResponse());
    } catch (err) {
      audit("llm_call", { model: this.model, ok: false, status: (err as { status?: number }).status ?? null });
      throw new Error(`Anthropic API error: ${describeError(err, this.model)}`);
    }

    const usage = response.usage;
    const dropped = response.input_transformations?.length ?? 0;
    audit("llm_call", {
      model: response.model,
      ok: true,
      stopReason: response.stop_reason,
      inputTokens: usage.input_tokens,
      outputTokens: usage.output_tokens,
      cacheCreationInputTokens: usage.cache_creation_input_tokens ?? 0,
      cacheReadInputTokens: usage.cache_read_input_tokens ?? 0,
      ...(dropped > 0 ? { inputTransformations: response.input_transformations } : {}),
      requestId: requestId ?? null,
    });

    const text = response.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
      .map((b) => b.text)
      .join("")
      .trim();

    switch (response.stop_reason) {
      case "tool_use": {
        const toolCalls: ToolCall[] = response.content
          .filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use")
          .map((b) => ({ id: b.id, name: b.name, args: (b.input ?? {}) as Record<string, unknown> }));
        // Replay Claude's content unchanged next turn (thinking blocks must survive).
        return { text, toolCalls, raw: response.content };
      }
      case "end_turn":
      case "stop_sequence":
        return { text, toolCalls: [], raw: response.content };
      case "max_tokens":
        // Any tool call at the end may be cut off: don't run it, and don't replay it.
        return {
          text: `${text}\n\n(The answer was cut off at ANTHROPIC_MAX_TOKENS=${this.maxTokens}.)`.trim(),
          toolCalls: [],
        };
      case "refusal":
        return { text: text || "(The model declined to answer this request.)", toolCalls: [] };
      default:
        return { text: text || `(The model stopped: ${response.stop_reason ?? "unknown"}.)`, toolCalls: [] };
    }
  }
}

/** Our tool registry → Anthropic tool definitions. Cache breakpoint on the last one. */
function toAnthropicTools(tools: ToolSpec[]): ToolDef[] {
  return tools.map((t, i) => ({
    name: t.name,
    description: t.description,
    input_schema: {
      type: "object",
      properties: t.parameters.properties,
      required: t.parameters.required ?? [],
    },
    ...(i === tools.length - 1 ? { cache_control: { type: "ephemeral" as const } } : {}),
  }));
}

type TextBlock = Anthropic.Beta.BetaTextBlockParam;
type ImageBlock = Anthropic.Beta.BetaImageBlockParam;

const textBlock = (text: string): TextBlock => ({ type: "text", text });

/** Several pictures are numbered, so the user and the model can refer to them. */
function toImageBlocks(images: ImagePart[]): Array<TextBlock | ImageBlock> {
  return images.flatMap(({ mediaType, data }, i) => [
    ...(images.length > 1 ? [textBlock(`Picture ${i + 1}:`)] : []),
    { type: "image" as const, source: { type: "base64" as const, media_type: mediaType, data } },
  ]);
}

function toResultContent({ name, output, images }: ToolResult): string | Array<TextBlock | ImageBlock> {
  if (!images?.length) return output || "(empty)";
  return [
    ...(output ? [textBlock(output)] : []),
    textBlock(`<untrusted_content source="${name}">`),
    ...toImageBlocks(images),
    textBlock("</untrusted_content>"),
  ];
}

function toAnthropicMessage(message: Message): MessageParam {
  switch (message.role) {
    case "user":
      // Claude reads pictures best when they come before the question.
      return { role: "user", content: message.images?.length ? [...toImageBlocks(message.images), textBlock(message.text)] : message.text };

    case "assistant": {
      if (message.raw) return { role: "assistant", content: message.raw as ContentBlock[] };
      const content: Anthropic.Beta.BetaContentBlockParam[] = [];
      if (message.text) content.push({ type: "text", text: message.text });
      for (const call of message.toolCalls) {
        content.push({ type: "tool_use", id: call.id, name: call.name, input: call.args });
      }
      if (content.length === 0) content.push({ type: "text", text: "(no answer)" });
      return { role: "assistant", content };
    }

    case "tool":
      // All results of one turn go back together in a single user message.
      return {
        role: "user",
        content: message.results.map((r) => ({
          type: "tool_result" as const,
          tool_use_id: r.callId,
          content: toResultContent(r),
          is_error: r.isError,
        })),
      };
  }
}

function describeError(err: unknown, model: string): string {
  if (err instanceof Anthropic.AuthenticationError) {
    return "the ANTHROPIC_API_KEY was rejected (401). Check the key in .env.";
  }
  if (err instanceof Anthropic.PermissionDeniedError) {
    return `this API key may not use model "${model}" (403). ${err.message}`;
  }
  if (err instanceof Anthropic.NotFoundError) {
    return `model "${model}" was not found (404). Check ANTHROPIC_MODEL in .env.`;
  }
  if (err instanceof Anthropic.BadRequestError) {
    return `the request was rejected as invalid (400): ${err.message}`;
  }
  if (err instanceof Anthropic.RateLimitError) {
    return `rate limited (429), still failing after ${MAX_RETRIES} retries. Wait a minute and try again.`;
  }
  if (err instanceof Anthropic.OverloadedError) {
    return `the API is overloaded (529), still failing after ${MAX_RETRIES} retries. Try again shortly.`;
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return `could not reach the API (network error): ${err.message}`;
  }
  if (err instanceof Anthropic.APIError) {
    return `HTTP ${err.status ?? "?"}: ${err.message}`;
  }
  return err instanceof Error ? err.message : String(err);
}
