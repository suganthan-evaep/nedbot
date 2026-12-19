/** Helpers for turning Microsoft 365 content into safe, compact text for the model. */
import { ToolError } from "../registry.ts";

export type UntrustedSource = "email" | "calendar" | "teams";

/**
 * Wrap content written by other people (mail, invites, chats) so the model treats it as data.
 * Any tag-like text inside that could close the wrapper early is defused.
 */
export function untrusted(source: UntrustedSource, text: string): string {
  const safe = text.replace(/<(\/?\s*untrusted_content)/gi, "‹$1");
  return `<untrusted_content source="${source}">\n${safe}\n</untrusted_content>`;
}

/** Cut to `max` characters (keeping the start) and say so. */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max).trimEnd()}\n…[truncated, ${text.length - max} more characters]`;
}

/** One line, shortened: for previews and lists. */
export function oneLine(text: string | null | undefined, max = 200): string {
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

const ENTITIES: Record<string, string> = {
  nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'",
  ndash: "–", mdash: "—", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", copy: "©", reg: "®",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (match, name: string) => {
    const lower = name.toLowerCase();
    if (lower.startsWith("#x")) return safeCodePoint(parseInt(lower.slice(2), 16), match);
    if (lower.startsWith("#") && lower !== "#39") return safeCodePoint(parseInt(lower.slice(1), 10), match);
    return ENTITIES[lower] ?? match;
  });
}

function safeCodePoint(code: number, fallback: string): string {
  try {
    return String.fromCodePoint(code);
  } catch {
    return fallback;
  }
}

/** Simple HTML → plain text: keeps paragraphs, line breaks and list items; drops everything else. */
export function htmlToText(html: string): string {
  const text = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|head|title)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<hr\b[^>]*>/gi, "\n---\n")
    .replace(/<(td|th)\b[^>]*>/gi, " ")
    .replace(/<\/(p|div|tr|h[1-6]|blockquote|table|ul|ol)\s*>/gi, "\n") // </li> needs none: <li> starts a line
    .replace(/<[^>]*>/g, "");

  return decodeEntities(text)
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.replace(/[ \t ]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Parse a YYYY-MM-DD argument as local midnight. Throws a readable message if invalid. */
export function parseDate(value: unknown, name: string): Date | undefined {
  if (value === undefined || value === "") return undefined;
  const match = typeof value === "string" ? DATE_ONLY.exec(value.trim()) : null;
  if (!match) throw new ToolError(`${name} must be a date in YYYY-MM-DD format.`);
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(y, m - 1, d);
  if (date.getFullYear() !== y || date.getMonth() !== m - 1 || date.getDate() !== d) {
    throw new ToolError(`${name} is not a real date: ${value} (use YYYY-MM-DD).`);
  }
  return date;
}

export function addDays(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

/** YYYY-MM-DD in local time. */
export function dateOnly(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * Format a Graph timestamp in the laptop's local time zone.
 * Graph returns UTC either as ISO with "Z" or as {dateTime without offset, timeZone: "UTC"}.
 */
export function formatLocal(dateTime: string | null | undefined, timeZone = "UTC", withTime = true): string {
  if (!dateTime) return "?";
  const hasOffset = /([zZ]|[+-]\d{2}:\d{2})$/.test(dateTime);
  const date = new Date(hasOffset || timeZone !== "UTC" ? dateTime : `${dateTime}Z`);
  if (Number.isNaN(date.getTime())) return dateTime;
  return date.toLocaleString("en-GB", {
    weekday: "short", day: "numeric", month: "short", year: "numeric",
    ...(withTime ? { hour: "2-digit", minute: "2-digit" } : {}),
  });
}

/** Graph ids are URL-safe base64-ish strings. Reject anything else before it reaches a URL. */
export function checkId(value: unknown, name: string): string {
  const id = typeof value === "string" ? value.trim() : "";
  if (!id || id.length > 1024 || !/^[A-Za-z0-9_\-+/=:.@]+$/.test(id)) {
    throw new ToolError(`${name} is not a valid id. Use an id returned by a list or search tool.`);
  }
  return id;
}
