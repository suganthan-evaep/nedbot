import type { ToolSpec, JsonSchemaObject } from "../llm/types.ts";

export type RiskLabel = "read" | "write" | "send" | "delete";

export type ToolArgs = Readonly<Record<string, unknown>>;

export interface Tool {
  name: string;
  description: string;
  risk: RiskLabel;
  parameters: JsonSchemaObject;
  run(args: ToolArgs): Promise<string>;
}

/** Thrown by tools for expected failures (bad path, not found, ...). Sent back to the model. */
export class ToolError extends Error {}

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
    return [...this.tools.values()].map((t) => ({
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
      prop.type === "string" ? typeof value === "string"
      : prop.type === "boolean" ? typeof value === "boolean"
      : prop.type === "integer" ? Number.isInteger(value)
      : typeof value === "number";
    if (!ok) return `Argument "${key}" must be of type ${prop.type}.`;
  }
  return null;
}

/** Keep long output readable for the model: head + tail with a marker in between. */
export function trimOutput(text: string, maxChars = 4000): string {
  if (text.length <= maxChars) return text;
  const half = Math.floor(maxChars / 2);
  const dropped = text.length - 2 * half;
  return `${text.slice(0, half)}\n\n…[${dropped} characters trimmed]…\n\n${text.slice(-half)}`;
}
