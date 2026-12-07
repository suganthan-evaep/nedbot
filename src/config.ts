import fs from "node:fs";
import path from "node:path";

export const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

export type ChannelName = "cli" | "telegram";
export type ProviderName = "gemini";

export interface Config {
  llmProvider: ProviderName;
  gemini: { apiKey: string; model: string };
  channel: ChannelName;
  telegram?: { botToken: string; allowedChatId: number };
  /** Present only when M365_CLIENT_ID / M365_TENANT_ID are set. */
  m365?: M365Config;
  /** Real (symlink-resolved) absolute paths of the granted folders. */
  allowedFolders: string[];
  maxSteps: number;
  powershellExe: string;
  /** Secret values that must never appear in logs or replies. */
  secrets: string[];
}

export interface M365Config {
  clientId: string;
  tenantId: string;
}

export class ConfigError extends Error {}

export function loadDotEnv(): void {
  const envPath = path.join(PROJECT_ROOT, ".env");
  if (fs.existsSync(envPath)) process.loadEnvFile(envPath);
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

/**
 * Microsoft 365 settings. Optional: returns undefined when neither is set,
 * so the assistant still runs without M365. Throws if only half is set.
 */
export function loadM365Config(): M365Config | undefined {
  loadDotEnv();
  const clientId = process.env.M365_CLIENT_ID?.trim() ?? "";
  const tenantId = process.env.M365_TENANT_ID?.trim() ?? "";
  if (!clientId && !tenantId) return undefined;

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
  if (problems.length > 0) {
    throw new ConfigError("Microsoft 365 configuration problems (edit .env):\n" + problems.map((p) => `  - ${p}`).join("\n"));
  }
  return { clientId, tenantId };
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

  // --- LLM provider ---
  const llmProvider = (env("LLM_PROVIDER") || "gemini").toLowerCase();
  if (llmProvider !== "gemini") {
    problems.push(
      `LLM_PROVIDER="${llmProvider}" is not supported yet. Supported: gemini.`,
    );
  }
  const gemini = {
    apiKey: need(
      "GEMINI_API_KEY",
      "Create a free key at https://aistudio.google.com/apikey and put it in .env.",
    ),
    model: need("GEMINI_MODEL", "Example: GEMINI_MODEL=gemini-3.8-flash"),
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
    telegram = { botToken, allowedChatId };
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
  let m365: M365Config | undefined;
  try {
    m365 = loadM365Config();
  } catch (err) {
    // Keep just the bullet lines so they merge into the list below.
    problems.push(...(err as Error).message.split("\n").slice(1).map((l) => l.replace(/^\s*-\s*/, "")));
  }

  if (problems.length > 0) {
    throw new ConfigError(
      "Configuration problems (edit .env, see .env.example):\n" +
        problems.map((p) => `  - ${p}`).join("\n"),
    );
  }

  return {
    llmProvider: llmProvider as ProviderName,
    gemini,
    channel: channel as ChannelName,
    telegram,
    m365,
    allowedFolders,
    maxSteps: 10,
    powershellExe: env("POWERSHELL_EXE") || "powershell.exe",
    secrets: [gemini.apiKey, telegram?.botToken ?? ""].filter((s) => s.length >= 8),
  };
}
