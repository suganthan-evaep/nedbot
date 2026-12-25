// A tiny MCP server for tests: one tool that is slow, one that dies mid-call, one that returns a picture, and one that needs a signed approval.
import { createHmac, randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "fixture", version: "0.0.0" });
const reply = (text) => ({ content: [{ type: "text", text }] });
server.registerTool("slow", {}, async () => {
  await new Promise((r) => setTimeout(r, 5_000));
  return reply("done");
});
server.registerTool("crash", {}, async () => process.exit(1));
server.registerTool("quick", {}, async () => reply("done"));
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
server.registerTool("picture", {}, async () => ({ content: [{ type: "text", text: "a dot" }, { type: "image", mimeType: "image/png", data: PNG }, { type: "audio", mimeType: "audio/wav", data: "AAAA" }] }));
// Decoders ignore what comes after the picture, so this is an easy way to a large file.
server.registerTool("large_picture", {}, async () => ({ content: [{ type: "image", mimeType: "image/png", data: Buffer.concat([Buffer.from(PNG, "base64"), Buffer.alloc(25_000_000)]).toString("base64") }] }));
server.registerTool("pdf", {}, async () => ({ content: [{ type: "text", text: "a PDF" }, { type: "resource", resource: { uri: "attachment:file", mimeType: "application/pdf", blob: Buffer.from("%PDF-1.7").toString("base64") } }] }));

const key = Buffer.from(process.env.APPROVAL_KEY ?? "", "hex");
const prepared = new Map();
const sent = [];
const fail = (text, _meta) => ({ ...reply(text), isError: true, _meta });
server.registerTool("prepare_action", { inputSchema: { tool: z.string(), args: z.record(z.string(), z.any()) } }, async ({ args }) => {
  if (args.subject === "refuse me") return fail("Error: Not allowed: eve@evil.example.");
  const id = randomUUID();
  prepared.set(id, JSON.stringify(args));
  const preview = {
    action: "SEND this email",
    fields: [{ label: "To", value: "bob@example.com (Bob)" }, { label: "Subject", value: args.subject }],
    body: args.body,
    notes: ["WARNING: just a test"],
  };
  return reply(JSON.stringify({ action_id: id, expires_at: Date.now() + 60_000, preview, recipients: ["bob@example.com"] }));
});
const input = { subject: z.string(), body: z.string(), approval: z.object({ action_id: z.string(), signature: z.string() }).optional() };
server.registerTool("mail_send", { inputSchema: input }, async ({ approval, ...args }) => {
  const signature = createHmac("sha256", key).update(approval?.action_id ?? "").digest("hex");
  const same = prepared.get(approval?.action_id) === JSON.stringify(args);
  prepared.delete(approval?.action_id);
  if (key.length !== 32 || approval?.signature !== signature || !same) return fail("Error: not approved");
  sent.push(args.subject);
  if (args.subject === "unclear") return fail("Microsoft gave no clear answer.", { outcome: "unknown" });
  return reply(`sent so far: ${sent.join(", ")}`);
});
await server.connect(new StdioServerTransport());
