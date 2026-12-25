import type { ActionPreview } from "../channels/types.ts";
import type { ImagePart, ToolSpec, JsonSchemaObject } from "../llm/types.ts";

/**
 * read            runs without asking
 * write/send/delete/interact   needs approval for each call
 * blocked         never runs (and isn't shown to the model)
 */
export type RiskLabel = "read" | "write" | "send" | "delete" | "interact" | "blocked";

export type ToolArgs = Readonly<Record<string, unknown>>;

export interface TextWithImages {
  text: string;
  images: ImagePart[];
}

export type ToolOutput = string | TextWithImages;

/** A call that is ready to run, and what it will do. */
export interface PreparedCall {
  preview: ActionPreview;
  /** Addresses it reaches, for the audit log. */
  recipients: string[];
  /** The approval must come before this time (epoch milliseconds). */
  expiresAt: number;
  /** Runs exactly what the preview shows. Used instead of the tool's own `run`. */
  run(): Promise<string>;
}

export interface Tool<Output extends ToolOutput = ToolOutput> {
  name: string;
  description: string;
  risk: RiskLabel;
  parameters: JsonSchemaObject;
  run(args: ToolArgs): Promise<Output>;
  /** Risk for this particular call, when it depends on the arguments. Defaults to `risk`. */
  riskFor?(args: ToolArgs): RiskLabel;
  /** Why this call may never run, whatever the user says. Undefined: it may. The reason goes to the model. */
  refuse?(args: ToolArgs): string | undefined;
  /** Looks up what this call will do, for the approval prompt, without doing it. Throws if it can't be done. */
  prepare?(args: ToolArgs): Promise<PreparedCall>;
  /** Extra lines for the approval prompt (page URL, element, typed text, ...). */
  approvalDetails?(args: ToolArgs): string[];
  /** Arguments as they may be logged or displayed, with secrets such as passwords masked. */
  displayArgs?(args: ToolArgs): Record<string, unknown>;
  /** Extra fields for this call's audit events (e.g. the page URL). */
  auditContext?(args: ToolArgs): Record<string, unknown>;
  /** Returns private content (mail, calendar, chats, documents): its arguments and output are never logged. */
  private?: boolean;
  /** Returns data from this computer (files, command output). Logged, but it must not leak through an `outbound` tool. */
  localData?: boolean;
  /** Can carry data out (e.g. in a URL): a `read` call needs approval once the conversation holds private content or local data. */
  outbound?: boolean;
}

/** Thrown by tools for expected failures (bad path, not found, ...). Sent back to the model. */
export class ToolError extends Error {}

/** Thrown when a call was sent but no answer came back: it may or may not have taken effect. */
export class OutcomeUnknownError extends Error {}

export class ToolRegistry {
  private tools = new Map<string, Tool>();

  register(tool: Tool): void {
    if (this.tools.has(tool.name)) throw new Error(`Duplicate tool: ${tool.name}`);
    this.tools.set(tool.name, tool);
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  /** What the model gets to see. Risk labels stay local. */
  specs(): ToolSpec[] {
    return [...this.tools.values()].filter((t) => t.risk !== "blocked").map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
  }
}

/**
 * Check args against the tool's schema: required fields present, types match,
 * no unexpected fields. Returns an error message, or null if valid.
 */
export function validateArgs(schema: JsonSchemaObject, args: Record<string, unknown>): string | null {
  for (const key of schema.required ?? []) {
    if (!(key in args)) return `Missing required argument "${key}".`;
  }
  for (const [key, value] of Object.entries(args)) {
    const prop = schema.properties[key];
    if (!prop) return `Unknown argument "${key}".`;
    const ok =
      prop.type === undefined ? true
      : prop.type === "string" ? typeof value === "string"
      : prop.type === "boolean" ? typeof value === "boolean"
      : prop.type === "integer" ? Number.isInteger(value)
      : prop.type === "array" ? Array.isArray(value)
      : prop.type === "object" ? typeof value === "object" && value !== null && !Array.isArray(value)
      : typeof value === "number";
    if (!ok) return `Argument "${key}" must be of type ${prop.type}.`;
    if (Array.isArray(prop.enum) && !prop.enum.includes(value)) {
      return `Argument "${key}" must be one of: ${prop.enum.map((v) => JSON.stringify(v)).join(", ")}.`;
    }
  }
  return null;
}

/** Mark text that other people may have written. Anything in it that could close the wrapper early is escaped. */
export function wrapUntrusted(source: string, text: string): string {
  const safe = text.replace(/<\/?untrusted_content/gi, (m) => m.replace("<", "&lt;"));
  return `<untrusted_content source="${source}">\n${safe}\n</untrusted_content>`;
}

/** Keep long output readable for the model: head + tail with a marker in between. */
export function trimOutput(text: string, maxChars = 4000): string {
  if (text.length <= maxChars) return text;
  const half = Math.floor(maxChars / 2);
  const dropped = text.length - 2 * half;
  return `${text.slice(0, half)}\n\n…[${dropped} characters trimmed]…\n\n${text.slice(-half)}`;
}
