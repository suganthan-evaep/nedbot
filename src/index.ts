import { Agent } from "./agent/loop.ts";
import { audit, redact, setSecrets } from "./audit/log.ts";
import { CliChannel } from "./channels/cli.ts";
import { TelegramChannel } from "./channels/telegram.ts";
import type { Channel } from "./channels/types.ts";
import { ConfigError, loadConfig, type Config } from "./config.ts";
import { McpManager } from "./mcp/client.ts";
import { loadMcpConfig } from "./mcp/config.ts";
import { MCP_TOOL_POLICY } from "./mcp/tool-policy.ts";
import { buildMcpTools } from "./mcp/tools.ts";
import { DocumentIndex } from "./documents/document-index.ts";
import { Extractor } from "./documents/extractor.ts";
import { ImageReader } from "./images/reader.ts";
import { AnthropicProvider } from "./llm/anthropic.ts";
import { speechIsInstalled, SpeechService } from "./speech/service.ts";
import { listFilesTool, readFileTool } from "./tools/files.ts";
import { runPowershellTool } from "./tools/powershell.ts";
import { readImageTool } from "./tools/read-image.ts";
import { ToolRegistry } from "./tools/registry.ts";
import { searchDocumentsTool } from "./tools/search-documents.ts";

function createChannel(config: Config, images: ImageReader, speech?: SpeechService): Channel {
  switch (config.channel) {
    case "cli":
      return new CliChannel();
    case "telegram":
      return new TelegramChannel(config.telegram!.botToken, config.telegram!.allowedChatId, images, speech);
  }
}

function createRegistry(config: Config, index: DocumentIndex | undefined, reader: Extractor, images: ImageReader): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register(listFilesTool(config.allowedFolders));
  registry.register(readFileTool(config.allowedFolders, reader));
  registry.register(readImageTool(config.allowedFolders, images));
  if (index) registry.register(searchDocumentsTool(config.allowedFolders, index));
  registry.register(runPowershellTool(config.allowedFolders[0], config.powershellExe));
  // Microsoft 365 tools come from the m365 MCP server (see mcp.config.json).
  return registry;
}

async function main(): Promise<void> {
  const config = loadConfig();
  setSecrets(config.secrets);

  const llm = new AnthropicProvider(config.anthropic);
  // Reading has its own process, so it never waits for the index to work through a folder.
  const reader = new Extractor();
  const images = new ImageReader();
  let index: DocumentIndex | undefined;
  try {
    index = new DocumentIndex(config.allowedFolders, new Extractor());
    void index.sync(); // in the background; a search that comes earlier waits for it
  } catch (err) {
    console.warn(`Warning: document search is off, its index could not be opened: ${(err as Error).message}`);
  }
  const registry = createRegistry(config, index, reader, images);

  // MCP servers: their tools go through the same registry, policy and audit log.
  const mcp = new McpManager(loadMcpConfig());
  const { started, failed } = await mcp.startAll();
  for (const f of failed) console.warn(`Warning: MCP server "${f.server}" did not start: ${f.error}`);
  const { tools: mcpTools, unlabeled } = buildMcpTools(mcp, MCP_TOOL_POLICY, images, reader);
  for (const tool of mcpTools) registry.register(tool);
  if (unlabeled.length > 0) {
    console.warn(`Warning: blocked ${unlabeled.length} MCP tool(s) with no label in src/mcp/tool-policy.ts: ${unlabeled.join(", ")}`);
    audit("mcp_server", { action: "unlabeled_tools_blocked", tools: unlabeled });
  }

  // Voice notes: a local speech-to-text service, only useful in Telegram.
  const speech = config.channel === "telegram" && speechIsInstalled() ? new SpeechService(config.speechLanguage) : undefined;
  // Load the model in the background; a voice note that arrives earlier waits for it.
  speech?.start().catch((err) => {
    console.warn(`Warning: voice notes don't work yet, the speech service did not start: ${redact((err as Error).message)}`);
  });

  let shuttingDown = false;
  const shutdown = async (code: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    reader.stop();
    images.stop();
    await Promise.all([mcp.shutdown(), speech?.stop(), index?.close()]);
    process.exit(code);
  };
  process.on("SIGINT", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));
  const channel = createChannel(config, images, speech);
  const agent = new Agent(llm, registry, config.allowedFolders, config.maxSteps);

  audit("startup", {
    provider: llm.name,
    channel: channel.name,
    allowedFolders: config.allowedFolders,
    tools: registry.specs().map((t) => t.name),
    mcpServers: started,
  });
  console.log(`Provider: ${llm.name} | Channel: ${channel.name}`);
  if (config.channel === "telegram") {
    console.log(`Voice notes: ${speech ? "on (transcribed on this computer)" : "off (run `npm run speech:setup` to install)"}`);
  }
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
    audit("reply", { conversationId: message.conversationId, text: agent.loggableText(message.conversationId, reply) });
    await channel.sendReply(message.conversationId, reply);
  });
  await shutdown(0);
}

main().catch((err) => {
  if (err instanceof ConfigError) {
    console.error(err.message);
  } else {
    console.error("Fatal error:", redact(err instanceof Error ? (err.stack ?? err.message) : String(err)));
  }
  process.exit(1);
});
