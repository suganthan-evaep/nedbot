import { addSecret } from "../audit/log.ts";
import type { Extractor } from "../documents/extractor.ts";
import { DocumentError } from "../documents/types.ts";
import type { Picture, Region } from "../images/prepare.ts";
import { toImagePart, type ImageReader } from "../images/reader.ts";
import type { ImagePart, JsonSchemaObject, JsonSchemaProperty } from "../llm/types.ts";
import { describePicture, REGION_PARAMETER, toRegion } from "../tools/read-image.ts";
import { ToolError, trimOutput, wrapUntrusted, type RiskLabel, type TextWithImages, type Tool, type ToolArgs } from "../tools/registry.ts";
import type { McpCallResult, McpManager, McpToolInfo } from "./client.ts";
import { PDF_HINT, PDF_PARAMETERS, PdfAttachments } from "./pdf-attachments.ts";
import { MAIL_WEB_HOSTS, OUTBOUND_TOOLS, PDF_TOOLS, PICTURE_TOOLS, PRIVATE_SERVERS, type McpRule } from "./tool-policy.ts";

/** Cap on what one MCP result may add to Claude's context. */
const MAX_OUTPUT_CHARS = 15_000;
const MAX_OUTPUT_IMAGES = 10;

/**
 * Arguments we never expose. Playwright's `filename` makes read tools (snapshot, screenshot,
 * console messages, ...) write files to disk, so with it they wouldn't be read-only any more.
 * `approval` is the proof that the user approved a call, which only the app may give.
 */
const HIDDEN_ARGS = new Set(["filename", "approval"]);

/** Field descriptions that look like a password or other secret input. */
const SECRET_FIELD = /pass(word|code|phrase)?|pwd|\bpin\b|otp|one[- ]?time|2fa|mfa|cvv|cvc|security code|secret|type=["']?password/i;

const REDACTED = "[redacted]";

const str = (v: unknown) => (typeof v === "string" ? v : "");

function isSecretField(...descriptions: unknown[]): boolean {
  return descriptions.some((d) => SECRET_FIELD.test(str(d)));
}

function trimForModel(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  return (
    `[Note: this result was ${text.length} characters and has been trimmed to about ${MAX_OUTPUT_CHARS}. ` +
    `Use browser_find to look for something specific.]\n` +
    trimOutput(text, MAX_OUTPUT_CHARS)
  );
}

/** What to know about a screenshot that isn't shown exactly as it is. */
function screenshotNote({ size, shown, original }: Picture): string {
  if (size.height < shown.height) {
    return (
      `The picture is very tall (${original.width} x ${original.height} pixels), so only the top ${Math.round((100 * size.height) / shown.height)}% of it is shown. ` +
      "To see something further down, take a screenshot of that element.\n"
    );
  }
  return size.width < original.width ? "The picture is shown smaller than it is. To read small text, take a screenshot of that element.\n" : "";
}

/** Get a server's pictures ready for the model. One that can't be opened becomes a note: the call itself worked. */
async function preparePictures(
  files: Uint8Array[],
  reader: ImageReader,
  note: (picture: Picture) => string,
  region?: Region,
): Promise<{ notes: string; images: ImagePart[] }> {
  let notes = files.length > MAX_OUTPUT_IMAGES ? `Only the first ${MAX_OUTPUT_IMAGES} of ${files.length} pictures are shown.\n` : "";
  const images: ImagePart[] = [];
  for (const bytes of files.slice(0, MAX_OUTPUT_IMAGES)) {
    try {
      const picture = await reader.read({ bytes, region });
      notes += note(picture);
      images.push(toImagePart(picture));
    } catch (err) {
      if (!(err instanceof DocumentError)) throw err;
      notes += `A picture can't be shown. ${err.message}\n`;
    }
  }
  return { notes, images };
}

/** Arguments the app adds to a server's tool, and handles itself. */
function ownParameters({ qualifiedName }: McpToolInfo): Record<string, JsonSchemaProperty> {
  if (PICTURE_TOOLS.has(qualifiedName)) return { region: REGION_PARAMETER };
  return PDF_TOOLS.has(qualifiedName) ? PDF_PARAMETERS : {};
}

/** Tells those apart from what the server gets. */
function splitArgs(args: ToolArgs, own: Record<string, JsonSchemaProperty>): { ours: ToolArgs; theirs: ToolArgs } {
  const pick = (mine: boolean) => Object.fromEntries(Object.entries(args).filter(([key]) => Object.hasOwn(own, key) === mine));
  return { ours: pick(true), theirs: pick(false) };
}

function toSchema(info: McpToolInfo): JsonSchemaObject {
  const props = { ...(info.inputSchema.properties as Record<string, JsonSchemaProperty>), ...ownParameters(info) };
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

/** The host an address leads to. Like the browser, accepts one without "https://". Empty if there is none. */
function hostOf(address: string): string {
  for (const candidate of [address, `https://${address}`]) {
    const host = URL.canParse(candidate) ? new URL(candidate).hostname : "";
    if (host) return host.toLowerCase().replace(/\.$/, "");
  }
  return "";
}

function isMailWeb(address: string): boolean {
  const host = hostOf(address);
  return MAIL_WEB_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

const MAIL_WEB_REFUSED =
  "Outlook and Teams on the web are off limits in the browser, because an approval there can't show who a message goes to. " +
  "Use the m365 tools if they can do this; otherwise tell the user to do it themselves.";

/** Browser tools that can leave a page without acting on it. */
const LEAVES_PAGE = new Set(["browser_navigate", "browser_navigate_back", "browser_tabs"]);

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
  reader: ImageReader,
  documents: Extractor,
): { tools: Tool[]; unlabeled: string[] } {
  const pages = new Map<string, PageTracker>();
  const pdfs = new PdfAttachments(documents, reader);
  const unlabeled: string[] = [];

  const tools = manager.tools().map((info): Tool => {
    const rule = policy[info.qualifiedName];
    if (rule === undefined) unlabeled.push(info.qualifiedName);
    const page = pages.get(info.server) ?? new PageTracker();
    pages.set(info.server, page);
    const inBrowser = info.server === "playwright";
    const returnsPicture = PICTURE_TOOLS.has(info.qualifiedName);
    const returnsPdf = PDF_TOOLS.has(info.qualifiedName);

    const baseRisk: RiskLabel = rule === undefined ? "blocked" : typeof rule === "function" ? "interact" : rule;

    const toModel = (result: McpCallResult): string => {
      const wrapped = wrapUntrusted(info.qualifiedName, trimForModel(result.text));
      if (result.isError) throw new ToolError(wrapped);
      return wrapped;
    };
    const toModelWithPictures = async (result: McpCallResult, region?: Region): Promise<string | TextWithImages> => {
      const text = toModel(result);
      if (!result.images?.length) return text;
      const note = returnsPicture ? (p: Picture) => `${describePicture(p, region)}\n` : screenshotNote;
      const { notes, images } = await preparePictures(result.images, reader, note, region);
      return { text: notes + text, images };
    };
    // Tools that take an `approval` only run what was prepared first, so the user sees what the server will really do.
    const canPrepare = "approval" in ((info.inputSchema.properties ?? {}) as object);

    return {
      name: info.qualifiedName,
      description: returnsPdf ? `${info.description} ${PDF_HINT}` : info.description,
      risk: baseRisk,
      parameters: toSchema(info),
      riskFor: typeof rule === "function" ? (args) => rule(args as Record<string, unknown>) : undefined,
      private: PRIVATE_SERVERS.has(info.server),
      outbound: OUTBOUND_TOOLS.has(info.qualifiedName),
      refuse(args) {
        if (!inBrowser) return undefined;
        const onMailWeb = page.url !== null && isMailWeb(page.url) && !LEAVES_PAGE.has(info.name);
        return onMailWeb || isMailWeb(str(args.url)) ? MAIL_WEB_REFUSED : undefined;
      },
      prepare:
        canPrepare ?
          async (args) => {
            const action = await manager.prepare(info.server, info.name, args as Record<string, unknown>).catch((err) => {
              throw err instanceof ToolError ? new ToolError(wrapUntrusted(info.qualifiedName, err.message)) : err;
            });
            return { ...action, run: async () => toModel(await action.run()) };
          }
        : undefined,
      displayArgs: maskArgs,
      approvalDetails: (args) => (inBrowser ? approvalLines(info, args, page) : []),
      auditContext: (args) => ({
        pageUrl: page.url,
        ...(info.name === "browser_navigate" && typeof args.url === "string" ? { targetUrl: args.url } : {}),
      }),
      async run(allArgs) {
        const { ours, theirs: args } = splitArgs(allArgs, ownParameters(info));
        if (returnsPdf) {
          return pdfs.show(info.qualifiedName, JSON.stringify([info.qualifiedName, args]), ours, async () => {
            const result = await manager.call(info.server, info.name, args as Record<string, unknown>);
            const text = toModel(result); // throws if the server reports an error
            if (!result.pdf) throw new ToolError(text);
            return result.pdf;
          });
        }
        const region = toRegion(ours.region);
        // From here on, these values are scrubbed from every log line (the server echoes them back).
        for (const s of secretValues(args)) addSecret(s);
        const result = await manager.call(info.server, info.name, args as Record<string, unknown>);
        if (inBrowser) {
          // Console output is the page's own text, so it could contain a fake "Page URL" line.
          if (info.name !== "browser_console_messages") page.update(result.text);
          if (page.url !== null && isMailWeb(page.url)) {
            return `The browser is now on Outlook or Teams, so the page is not shown. ${MAIL_WEB_REFUSED} To go on browsing, navigate to another site.`;
          }
        }
        return toModelWithPictures(result, region);
      },
    };
  });

  return { tools, unlabeled };
}
