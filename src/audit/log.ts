import fs from "node:fs";
import path from "node:path";
import { PROJECT_ROOT } from "../config.ts";

const LOG_DIR = path.join(PROJECT_ROOT, "logs");
const LOG_FILE = path.join(LOG_DIR, "audit.jsonl");

let secrets: string[] = [];

/** Register secret values (API keys, tokens) that must never be written anywhere. */
export function setSecrets(values: string[]): void {
  secrets = values.filter((v) => v.length > 0);
}

/** Add a secret found at runtime (e.g. a password typed into a web page). Short values are ignored. */
export function addSecret(value: string): void {
  if (value.length >= 4 && !secrets.includes(value)) secrets.push(value);
}

/** Replace every known secret value in a string with [REDACTED]. */
export function redact(text: string): string {
  let out = text;
  for (const s of secrets) out = out.split(s).join("[REDACTED]");
  return out;
}

/** What the log gets instead of private content (mail, calendar, chats, documents). */
export function omitted(text: string): string {
  return `[omitted: ${text.length} chars]`;
}

export type AuditEvent =
  | "startup"
  | "request"
  | "llm_call"
  | "llm_response"
  | "tool_proposed"
  | "policy_decision"
  | "approval_result"
  | "tool_output"
  | "reply"
  | "error"
  | "ignored_chat"
  | "mcp_server"
  | "speech"
  | "voice_note"
  | "picture"
  | "document_index";

/** Append one event to logs/audit.jsonl. Synchronous so nothing is lost on crash. */
export function audit(event: AuditEvent, data: Record<string, unknown>): void {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const line = JSON.stringify({ ts: new Date().toISOString(), event, ...data });
  fs.appendFileSync(LOG_FILE, redact(line) + "\n", "utf8");
}
