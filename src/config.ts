import fs from "node:fs";
import path from "node:path";

export const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

export type ChannelName = "cli" | "telegram";
export interface Config {
  anthropic: { apiKey: string; model: string; maxTokens: number };
  channel: ChannelName;
  telegram?: { botToken: string; allowedChatId: number };
  /** Language code for voice notes, e.g. "en". Empty: detect it for each one. */
  speechLanguage: string;
  /** Real (symlink-resolved) absolute paths of the granted folders. */
  allowedFolders: string[];
  maxSteps: number;
  powershellExe: string;
  /** Secret values that must never appear in logs or replies. */
  secrets: string[];
}

export class ConfigError extends Error {}

export function loadDotEnv(): void {
  const envPath = path.join(PROJECT_ROOT, ".env");
  if (fs.existsSync(envPath)) process.loadEnvFile(envPath);
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

/**
 * Problems with the Microsoft 365 settings, which mcp.config.json passes to the m365 server.
 * Checked here because a server that fails to start can't show a clear message.
 * Both empty is fine: the assistant then runs without Microsoft 365.
 */
function m365Problems(): string[] {
  const clientId = process.env.M365_CLIENT_ID?.trim() ?? "";
  const tenantId = process.env.M365_TENANT_ID?.trim() ?? "";
  if (!clientId && !tenantId) return [];

  const problems: string[] = [];
  if (!GUID.test(clientId)) {
    problems.push(
      clientId
        ? `M365_CLIENT_ID must be a GUID (the "Application (client) ID" of your Entra app).`
        : "M365_CLIENT_ID is missing. Copy the Application (client) ID from your Entra app registration.",
    );
  }
  if (!GUID.test(tenantId) && !DOMAIN.test(tenantId) && tenantId !== "organizations") {
    problems.push(
      tenantId
        ? `M365_TENANT_ID must be your Directory (tenant) ID GUID or a domain like contoso.onmicrosoft.com.`
        : "M365_TENANT_ID is missing. Copy the Directory (tenant) ID from your Entra app registration.",
    );
  }
  return problems;
}

export function loadConfig(): Config {
  loadDotEnv();
  const problems: string[] = [];
  const env = (name: string) => process.env[name]?.trim() ?? "";

  const need = (name: string, hint: string): string => {
    const value = env(name);
    if (!value) problems.push(`${name} is missing. ${hint}`);
    return value;
  };

  // --- LLM (Anthropic Claude) ---
  const maxTokensRaw = env("ANTHROPIC_MAX_TOKENS") || "4096";
  const maxTokens = Number(maxTokensRaw);
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 1) {
    problems.push(`ANTHROPIC_MAX_TOKENS must be a positive whole number (got "${maxTokensRaw}").`);
  }
  const anthropic = {
    apiKey: need(
      "ANTHROPIC_API_KEY",
      "Create a key at https://platform.claude.com/settings/keys and put it in .env.",
    ),
    model: env("ANTHROPIC_MODEL") || "claude-sonnet-5-5",
    maxTokens,
  };

  // --- Channel ---
  const channel = (env("CHANNEL") || "cli").toLowerCase();
  if (channel !== "cli" && channel !== "telegram") {
    problems.push(`CHANNEL="${channel}" is invalid. Use "cli" or "telegram".`);
  }

  let telegram: Config["telegram"];
  if (channel === "telegram") {
    const botToken = need(
      "TELEGRAM_BOT_TOKEN",
      "Create a bot with @BotFather in Telegram and paste its token.",
    );
    const chatIdRaw = need(
      "TELEGRAM_ALLOWED_CHAT_ID",
      "See the README section 'Find your chat ID'.",
    );
    const allowedChatId = Number(chatIdRaw);
    if (chatIdRaw && !Number.isSafeInteger(allowedChatId)) {
      problems.push(
        `TELEGRAM_ALLOWED_CHAT_ID must be a number (got "${chatIdRaw}").`,
      );
    }
    if (allowedChatId < 0) {
      problems.push(
        "TELEGRAM_ALLOWED_CHAT_ID is a group. Use the ID of your private chat with the bot (a positive number): in a group, other people could approve calls.",
      );
    }
    telegram = { botToken, allowedChatId };
  }

  // --- Voice notes (optional) ---
  const speechLanguage = env("SPEECH_LANGUAGE").toLowerCase();
  if (speechLanguage && !/^[a-z]{2,3}$/.test(speechLanguage)) {
    problems.push(`SPEECH_LANGUAGE must be a language code such as "en" (got "${speechLanguage}"), or empty to detect it.`);
  }

  // --- Granted folders ---
  const allowedFolders: string[] = [];
  const foldersRaw = need(
    "ALLOWED_FOLDERS",
    "Separate several folders with ';'. Example: ALLOWED_FOLDERS=C:\\Users\\me\\Documents\\assistant",
  );
  for (const entry of foldersRaw.split(";").map((s) => s.trim()).filter(Boolean)) {
    if (!path.isAbsolute(entry)) {
      problems.push(`ALLOWED_FOLDERS entry "${entry}" must be an absolute path.`);
      continue;
    }
    try {
      const real = fs.realpathSync.native(entry);
      if (!fs.statSync(real).isDirectory()) {
        problems.push(`ALLOWED_FOLDERS entry "${entry}" is not a folder.`);
        continue;
      }
      allowedFolders.push(real);
    } catch {
      problems.push(`ALLOWED_FOLDERS entry "${entry}" does not exist.`);
    }
  }

  // --- Microsoft 365 (optional) ---
  problems.push(...m365Problems());

  if (problems.length > 0) {
    throw new ConfigError(
      "Configuration problems (edit .env, see .env.example):\n" +
        problems.map((p) => `  - ${p}`).join("\n"),
    );
  }

  return {
    anthropic,
    channel: channel as ChannelName,
    telegram,
    speechLanguage,
    allowedFolders,
    maxSteps: 10,
    powershellExe: env("POWERSHELL_EXE") || "powershell.exe",
    secrets: [anthropic.apiKey, telegram?.botToken ?? ""].filter((s) => s.length >= 8),
  };
}
