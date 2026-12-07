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

/** Replace every known secret value in a string with [REDACTED]. */
export function redact(text: string): string {
  let out = text;
  for (const s of secrets) out = out.split(s).join("[REDACTED]");
  return out;
}

export type AuditEvent =
  | "startup"
  | "request"
  | "llm_response"
  | "tool_proposed"
  | "policy_decision"
  | "approval_result"
  | "tool_output"
  | "reply"
  | "error"
  | "ignored_chat"
  | "m365_auth"
  | "graph_call";

/** Append one event to logs/audit.jsonl. Synchronous so nothing is lost on crash. */
export function audit(event: AuditEvent, data: Record<string, unknown>): void {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const line = JSON.stringify({ ts: new Date().toISOString(), event, ...data });
  fs.appendFileSync(LOG_FILE, redact(line) + "\n", "utf8");
}
