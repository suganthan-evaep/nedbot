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
  /** Real (symlink-resolved) absolute paths of the granted folders. */
  allowedFolders: string[];
  maxSteps: number;
  powershellExe: string;
  /** Secret values that must never appear in logs or replies. */
  secrets: string[];
}

export class ConfigError extends Error {}

function loadDotEnv(): void {
  const envPath = path.join(PROJECT_ROOT, ".env");
  if (fs.existsSync(envPath)) process.loadEnvFile(envPath);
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
    allowedFolders,
    maxSteps: 10,
    powershellExe: env("POWERSHELL_EXE") || "powershell.exe",
    secrets: [gemini.apiKey, telegram?.botToken ?? ""].filter((s) => s.length >= 8),
  };
}
