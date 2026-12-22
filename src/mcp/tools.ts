import { addSecret } from "../audit/log.ts";
import type { JsonSchemaObject, JsonSchemaProperty } from "../llm/types.ts";
import { ToolError, trimOutput, type RiskLabel, type Tool, type ToolArgs } from "../tools/registry.ts";
import type { McpManager, McpToolInfo } from "./client.ts";
import { OUTBOUND_TOOLS, PRIVATE_SERVERS, type McpRule } from "./tool-policy.ts";

/** Cap on what one MCP result may add to Claude's context. */
const MAX_OUTPUT_CHARS = 15_000;

/**
 * Arguments we never expose. Playwright's `filename` makes read tools (snapshot, screenshot,
 * console messages, ...) write files to disk, so with it they wouldn't be read-only any more.
 */
const HIDDEN_ARGS = new Set(["filename"]);

/** Field descriptions that look like a password or other secret input. */
const SECRET_FIELD = /pass(word|code|phrase)?|pwd|\bpin\b|otp|one[- ]?time|2fa|mfa|cvv|cvc|security code|secret|type=["']?password/i;

const REDACTED = "[redacted]";

const str = (v: unknown) => (typeof v === "string" ? v : "");

function isSecretField(...descriptions: unknown[]): boolean {
  return descriptions.some((d) => SECRET_FIELD.test(str(d)));
}

/** Escape anything that could close our wrapper early. */
function wrapUntrusted(source: string, text: string): string {
  const safe = text.replace(/<\/?untrusted_content/gi, (m) => m.replace("<", "&lt;"));
  return `<untrusted_content source="${source}">\n${safe}\n</untrusted_content>`;
}

function trimForModel(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  return (
    `[Note: this result was ${text.length} characters and has been trimmed to about ${MAX_OUTPUT_CHARS}. ` +
    `Use browser_find to look for something specific.]\n` +
    trimOutput(text, MAX_OUTPUT_CHARS)
  );
}

function toSchema(info: McpToolInfo): JsonSchemaObject {
  const props = (info.inputSchema.properties ?? {}) as Record<string, JsonSchemaProperty>;
  const required = (info.inputSchema.required as string[] | undefined) ?? [];
  return {
    type: "object",
    properties: Object.fromEntries(Object.entries(props).filter(([k]) => !HIDDEN_ARGS.has(k))),
    required: required.filter((k) => !HIDDEN_ARGS.has(k)),
  };
}

/** Per-server browser state, read from the tool responses ("- Page URL: ..."). */
class PageTracker {
  url: string | null = null;
  update(text: string): void {
    const matches = [...text.matchAll(/^- Page URL: (\S+)/gm)];
    if (matches.length > 0) this.url = matches[matches.length - 1][1];
  }
}

/** Arguments with secret values masked, for approval prompts and the audit log. */
function maskArgs(args: ToolArgs): Record<string, unknown> {
  const copy = structuredClone(args) as Record<string, unknown>;
  if (typeof copy.text === "string" && isSecretField(copy.element, copy.target)) copy.text = REDACTED;
  if (typeof copy.promptText === "string" && isSecretField(copy.promptText)) copy.promptText = REDACTED;
  if (Array.isArray(copy.fields)) {
    copy.fields = copy.fields.map((f: Record<string, unknown>) =>
      isSecretField(f?.element, f?.name, f?.target) ? { ...f, value: REDACTED } : f,
    );
  }
  return copy;
}

/** Secret values in this call, so they are scrubbed from everything logged afterwards. */
function secretValues(args: ToolArgs): string[] {
  const out: string[] = [];
  if (typeof args.text === "string" && isSecretField(args.element, args.target)) out.push(args.text);
  if (Array.isArray(args.fields)) {
    for (const f of args.fields as Array<Record<string, unknown>>) {
      if (isSecretField(f?.element, f?.name, f?.target) && typeof f?.value === "string") out.push(f.value);
    }
  }
  return out;
}

function approvalLines(info: McpToolInfo, args: ToolArgs, page: PageTracker): string[] {
  const shown = maskArgs(args);
  const lines = [`Page: ${page.url ?? "(no page open yet)"}`];
  if (info.name === "browser_navigate") lines.push(`Go to: ${str(args.url)}`);
  if (str(args.element)) lines.push(`Element: ${str(args.element)}`);
  if (typeof shown.text === "string") lines.push(`Text to type: ${JSON.stringify(shown.text)}${args.submit ? " (then press Enter)" : ""}`);
  if (Array.isArray(shown.fields)) {
    lines.push("Fields to fill:");
    for (const f of shown.fields as Array<Record<string, unknown>>) {
      lines.push(`  - ${str(f.element) || str(f.name)} (${str(f.type)}): ${JSON.stringify(f.value)}`);
    }
  }
  if (str(args.key)) lines.push(`Key: ${str(args.key)}`);
  if (Array.isArray(args.values)) lines.push(`Option(s): ${args.values.map(String).join(", ")}`);
  if (str(args.startElement)) lines.push(`Drag: ${str(args.startElement)} → ${str(args.endElement)}`);
  if (info.name === "browser_tabs") lines.push(`Tab action: ${str(args.action)}${str(args.url) ? ` ${str(args.url)}` : ""}`);
  if (info.name === "browser_handle_dialog") {
    lines.push(`Dialog: ${args.accept ? "accept" : "dismiss"}${typeof shown.promptText === "string" ? `, answer ${JSON.stringify(shown.promptText)}` : ""}`);
  }
  return lines;
}

/**
 * Turn the tools reported by the MCP servers into registry tools.
 * Tools without a label in the policy are registered as `blocked` (never shown to the
 * model, refused if called) and returned in `unlabeled` so startup can warn about them.
 */
export function buildMcpTools(
  manager: McpManager,
  policy: Record<string, McpRule>,
): { tools: Tool[]; unlabeled: string[] } {
  const pages = new Map<string, PageTracker>();
  const unlabeled: string[] = [];

  const tools = manager.tools().map((info): Tool => {
    const rule = policy[info.qualifiedName];
    if (rule === undefined) unlabeled.push(info.qualifiedName);
    const page = pages.get(info.server) ?? new PageTracker();
    pages.set(info.server, page);

    const baseRisk: RiskLabel = rule === undefined ? "blocked" : typeof rule === "function" ? "interact" : rule;

    return {
      name: info.qualifiedName,
      description: info.description,
      risk: baseRisk,
      parameters: toSchema(info),
      riskFor: typeof rule === "function" ? (args) => rule(args as Record<string, unknown>) : undefined,
      private: PRIVATE_SERVERS.has(info.server),
      outbound: OUTBOUND_TOOLS.has(info.qualifiedName),
      displayArgs: maskArgs,
      approvalDetails: (args) => approvalLines(info, args, page),
      auditContext: (args) => ({
        pageUrl: page.url,
        ...(info.name === "browser_navigate" && typeof args.url === "string" ? { targetUrl: args.url } : {}),
      }),
      async run(args) {
        // From here on, these values are scrubbed from every log line (the server echoes them back).
        for (const s of secretValues(args)) addSecret(s);
        const result = await manager.call(info.server, info.name, args as Record<string, unknown>);
        page.update(result.text);
        const wrapped = wrapUntrusted(info.qualifiedName, trimForModel(result.text));
        if (result.isError) throw new ToolError(wrapped);
        return wrapped;
      },
    };
  });

  return { tools, unlabeled };
}
