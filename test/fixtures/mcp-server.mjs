// A tiny MCP server for tests: one tool that is slow, one that dies mid-call.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const server = new McpServer({ name: "fixture", version: "0.0.0" });
const reply = (text) => ({ content: [{ type: "text", text }] });
server.registerTool("slow", {}, async () => {
  await new Promise((r) => setTimeout(r, 5_000));
  return reply("done");
});
server.registerTool("crash", {}, async () => process.exit(1));
server.registerTool("quick", {}, async () => reply("done"));
await server.connect(new StdioServerTransport());
