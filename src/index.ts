import { Agent } from "./agent/loop.ts";
import { audit, redact, setSecrets } from "./audit/log.ts";
import { CliChannel } from "./channels/cli.ts";
import { TelegramChannel } from "./channels/telegram.ts";
import type { Channel } from "./channels/types.ts";
import { ConfigError, loadConfig, type Config } from "./config.ts";
import { GeminiProvider } from "./llm/gemini.ts";
import type { LLMProvider } from "./llm/types.ts";
import { listFilesTool, readFileTool } from "./tools/files.ts";
import { m365Tools } from "./tools/m365/index.ts";
import { runPowershellTool } from "./tools/powershell.ts";
import { ToolRegistry } from "./tools/registry.ts";

function createProvider(config: Config): LLMProvider {
  switch (config.llmProvider) {
    case "gemini":
      return new GeminiProvider(config.gemini.apiKey, config.gemini.model);
    // Later: case "anthropic": return new ClaudeProvider(...)
  }
}

function createChannel(config: Config): Channel {
  switch (config.channel) {
    case "cli":
      return new CliChannel();
    case "telegram":
      return new TelegramChannel(config.telegram!.botToken, config.telegram!.allowedChatId);
  }
}

function createRegistry(config: Config): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register(listFilesTool(config.allowedFolders));
  registry.register(readFileTool(config.allowedFolders));
  registry.register(runPowershellTool(config.allowedFolders[0], config.powershellExe));
  // Microsoft 365 tools only when M365_CLIENT_ID / M365_TENANT_ID are set.
  if (config.m365) for (const tool of m365Tools()) registry.register(tool);
  return registry;
}

async function main(): Promise<void> {
  const config = loadConfig();
  setSecrets(config.secrets);

  const llm = createProvider(config);
  const registry = createRegistry(config);
  const channel = createChannel(config);
  const agent = new Agent(llm, registry, config.allowedFolders, config.maxSteps);

  audit("startup", {
    provider: llm.name,
    channel: channel.name,
    allowedFolders: config.allowedFolders,
    tools: registry.specs().map((t) => t.name),
  });
  console.log(`Provider: ${llm.name} | Channel: ${channel.name}`);
  console.log(`Granted folders: ${config.allowedFolders.join("; ")}`);

  await channel.receive(async (message) => {
    let reply: string;
    try {
      reply = await agent.handle(message, channel);
    } catch (err) {
      const text = redact(err instanceof Error ? err.message : String(err));
      audit("error", { conversationId: message.conversationId, message: text });
      reply = `Error: ${text}`;
    }
    audit("reply", { conversationId: message.conversationId, text: reply });
    await channel.sendReply(message.conversationId, reply);
  });
}

main().catch((err) => {
  if (err instanceof ConfigError) {
    console.error(err.message);
  } else {
    console.error("Fatal error:", redact(err instanceof Error ? (err.stack ?? err.message) : String(err)));
  }
  process.exit(1);
});
