import { randomUUID } from "node:crypto";
import { GoogleGenAI, type Content, type Part } from "@google/genai";
import type { LLMProvider, LLMResponse, Message, ToolCall, ToolSpec } from "./types.ts";

export class GeminiProvider implements LLMProvider {
  readonly name: string;
  private client: GoogleGenAI;
  private model: string;

  constructor(apiKey: string, model: string) {
    this.client = new GoogleGenAI({ apiKey });
    this.model = model;
    this.name = `gemini (${model})`;
  }

  async generate(input: { system: string; messages: Message[]; tools: ToolSpec[] }): Promise<LLMResponse> {
    let response;
    try {
      response = await this.client.models.generateContent({
        model: this.model,
        contents: input.messages.map(toGeminiContent),
        config: {
          systemInstruction: input.system,
          tools: [
            {
              functionDeclarations: input.tools.map((t) => ({
                name: t.name,
                description: t.description,
                parametersJsonSchema: t.parameters,
              })),
            },
          ],
        },
      });
    } catch (err) {
      throw new Error(`Gemini API error: ${describeError(err)}`);
    }

    const candidate = response.candidates?.[0];
    const content = candidate?.content;
    if (!content?.parts?.length) {
      const reason = candidate?.finishReason ?? response.promptFeedback?.blockReason ?? "unknown";
      return { text: `(The model returned no answer. Reason: ${reason})`, toolCalls: [] };
    }

    const text = content.parts
      .filter((p) => typeof p.text === "string" && !p.thought)
      .map((p) => p.text)
      .join("")
      .trim();

    const toolCalls: ToolCall[] = content.parts
      .filter((p) => p.functionCall?.name)
      .map((p) => ({
        id: p.functionCall!.id ?? randomUUID(),
        name: p.functionCall!.name!,
        args: (p.functionCall!.args ?? {}) as Record<string, unknown>,
      }));

    return { text, toolCalls, raw: content };
  }
}

function toGeminiContent(message: Message): Content {
  switch (message.role) {
    case "user":
      return { role: "user", parts: [{ text: message.text }] };

    case "assistant": {
      // Replay Gemini's own content so thought signatures survive.
      if (message.raw) return message.raw as Content;
      const parts: Part[] = [];
      if (message.text) parts.push({ text: message.text });
      for (const call of message.toolCalls) {
        parts.push({ functionCall: { id: call.id, name: call.name, args: call.args } });
      }
      return { role: "model", parts };
    }

    case "tool":
      return {
        role: "user",
        parts: message.results.map((r) => ({
          functionResponse: {
            id: r.callId,
            name: r.name,
            response: r.isError ? { error: r.output } : { output: r.output },
          },
        })),
      };
  }
}

function describeError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/API key not valid|API_KEY_INVALID/i.test(msg)) return "the GEMINI_API_KEY is not valid.";
  if (/429|RESOURCE_EXHAUSTED/i.test(msg)) return "rate limit / free-tier quota reached. Wait a minute and try again.";
  if (/404|not found/i.test(msg)) return `model not found. Check GEMINI_MODEL. (${msg})`;
  return msg;
}
