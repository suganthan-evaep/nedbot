/**
 * `npm run mcp:list` — start every enabled MCP server, print the tools it reports, and exit.
 * Use it after adding a server or updating one, to see what needs a label in tool-policy.ts.
 */
import fs from "node:fs";
import path from "node:path";
import { PROJECT_ROOT } from "../config.ts";
import { McpManager } from "./client.ts";
import { loadMcpConfig } from "./config.ts";

const envFile = path.join(PROJECT_ROOT, ".env");
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const manager = new McpManager(loadMcpConfig());
const { failed } = await manager.startAll();
for (const f of failed) console.error(`FAILED to start "${f.server}": ${f.error}`);

for (const t of manager.tools()) {
  const props = Object.keys((t.inputSchema.properties as Record<string, unknown> | undefined) ?? {});
  const firstLine = t.description.split("\n")[0];
  console.log(`${t.qualifiedName}\t(${props.join(", ")})\t${firstLine}`);
}
await manager.shutdown();
