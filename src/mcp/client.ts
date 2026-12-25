import { spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { addSecret, audit } from "../audit/log.ts";
import type { ActionPreview } from "../channels/types.ts";
import { PROJECT_ROOT } from "../config.ts";
import { OutcomeUnknownError, ToolError } from "../tools/registry.ts";
import type { McpServerConfig } from "./config.ts";

/** A tool as an MCP server reports it, plus our prefixed name. */
export interface McpToolInfo {
  server: string;
  /** Name the server uses, e.g. "browser_navigate". */
  name: string;
  /** Name we register, e.g. "playwright__browser_navigate". */
  qualifiedName: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpCallResult {
  /** Text parts joined; parts that are neither text nor a picture are replaced with a short note. */
  text: string;
  /** Picture files, as the server sent them. */
  images?: Uint8Array[];
  /** A PDF file, as the server sent it. */
  pdf?: Uint8Array;
  isError: boolean;
}

/** A call the server has prepared. `run` carries it out, so call it only after the user approved. */
export interface PreparedAction {
  preview: ActionPreview;
  recipients: string[];
  expiresAt: number;
  run(): Promise<McpCallResult>;
}

/** The server's tool that says what a call would do. */
const PREPARE_TOOL = "prepare_action";

const STARTUP_TIMEOUT_MS = 60_000;
const CALL_TIMEOUT_MS = 120_000;
/** The SDK drops the connection on a larger message. Its default of 10 MB is too small for some photos and screenshots. */
const MAX_MESSAGE_BYTES = 50_000_000;
const MAX_RESTARTS = 5;
/** A server that stayed up this long gets its restart budget back. */
const STABLE_AFTER_MS = 60_000;

/** Errors a server answers with instead of running the call. After any other error, it may have run. */
const NOT_RUN: number[] = [ErrorCode.InvalidParams, ErrorCode.MethodNotFound];

export const qualify = (server: string, tool: string) => `${server}__${tool}`;

/**
 * On Windows, `npx`/`npm` are batch files (npx.cmd), which can't be spawned as plain
 * executables. Use the .cmd name; cross-spawn (used by the SDK) runs it via cmd.exe
 * with correct argument escaping.
 */
export function resolveCommand(command: string): string {
  if (process.platform !== "win32") return command;
  if (path.extname(command)) return command;
  return ["npx", "npm", "pnpm", "yarn"].includes(command.toLowerCase()) ? `${command}.cmd` : command;
}

class McpServer {
  readonly config: McpServerConfig;
  tools: McpToolInfo[] = [];
  private client?: Client;
  private transport?: StdioClientTransport;
  private ready?: Promise<void>;
  private stopping = false;
  private restarts = 0;
  private startedAt = 0;
  stderrTail: string[] = [];
  private approvalKey = "";

  private callTimeoutMs: number;

  constructor(config: McpServerConfig, callTimeoutMs: number) {
    this.config = config;
    this.callTimeoutMs = callTimeoutMs;
  }

  /** Stop treating exits as crashes (Ctrl+C reaches the server process too). */
  markStopping(): void {
    this.stopping = true;
  }

  get pid(): number | null {
    return this.transport?.pid ?? null;
  }

  start(): Promise<void> {
    this.ready = this.connect();
    return this.ready;
  }

  private async connect(): Promise<void> {
    const { approvalKeyEnv } = this.config;
    this.approvalKey = randomBytes(32).toString("hex");
    addSecret(this.approvalKey);
    const transport = new StdioClientTransport({
      command: resolveCommand(this.config.command),
      args: this.config.args,
      // Only a safe default set (PATH, SystemRoot, ...) plus what the config names:
      // our own secrets (API keys, bot token) never reach MCP servers.
      env: { ...getDefaultEnvironment(), ...this.config.env, ...(approvalKeyEnv ? { [approvalKeyEnv]: this.approvalKey } : {}) },
      cwd: PROJECT_ROOT,
      stderr: "pipe",
      maxBufferSize: MAX_MESSAGE_BYTES,
    });
    transport.stderr?.on("data", (chunk: Buffer) => {
      this.stderrTail.push(...chunk.toString("utf8").split(/\r?\n/).filter(Boolean));
      this.stderrTail = this.stderrTail.slice(-20);
    });

    const client = new Client({ name: "remote-ai-assistant", version: "0.1.0" });
    client.onclose = () => this.onClosed(client);

    await client.connect(transport, { timeout: STARTUP_TIMEOUT_MS });
    const { tools } = await client.listTools(undefined, { timeout: STARTUP_TIMEOUT_MS });

    this.client = client;
    this.transport = transport;
    this.startedAt = Date.now();
    const names = tools.map((t) => t.name).sort();
    const previous = this.tools.map((t) => t.name).sort();
    if (previous.length > 0 && names.join() !== previous.join()) {
      // Tools are registered once at startup; a changed list after a restart needs an app restart.
      audit("mcp_server", { server: this.config.name, action: "tool_list_changed", before: previous, after: names });
    }
    this.tools = tools.map((t) => ({
      server: this.config.name,
      name: t.name,
      qualifiedName: qualify(this.config.name, t.name),
      description: t.description ?? "",
      inputSchema: t.inputSchema as Record<string, unknown>,
    }));
  }

  private onClosed(client: Client): void {
    if (client !== this.client || this.stopping) return;
    this.client = undefined;
    if (Date.now() - this.startedAt > STABLE_AFTER_MS) this.restarts = 0;
    this.ready = this.restartLoop();
    this.ready.catch(() => {}); // surfaced to callers by call()
  }

  /** Restart with exponential backoff (1s, 2s, 4s, ...), up to MAX_RESTARTS attempts. */
  private async restartLoop(): Promise<void> {
    while (this.restarts < MAX_RESTARTS && !this.stopping) {
      this.restarts++;
      const delay = 1000 * 2 ** (this.restarts - 1);
      const stderr = this.stderrTail.slice(-5);
      audit("mcp_server", { server: this.config.name, action: "restarting", attempt: this.restarts, delayMs: delay, stderr });
      console.error(`MCP server "${this.config.name}" stopped; restarting in ${delay / 1000}s (attempt ${this.restarts}/${MAX_RESTARTS}).`);
      await new Promise((r) => setTimeout(r, delay));
      if (this.stopping) break;
      try {
        this.killTree(); // leftovers of the crashed instance
        await this.connect();
        audit("mcp_server", { server: this.config.name, action: "restarted", attempt: this.restarts });
        return;
      } catch (err) {
        audit("mcp_server", { server: this.config.name, action: "restart_failed", error: (err as Error).message });
      }
    }
    if (this.stopping) return; // shutting down: not a failure
    audit("mcp_server", { server: this.config.name, action: "gave_up", restarts: this.restarts, stderr: this.stderrTail.slice(-5) });
    console.error(`MCP server "${this.config.name}" keeps crashing; giving up until the app restarts.`);
    throw new Error(`MCP server "${this.config.name}" is down.`);
  }

  async call(tool: string, args: Record<string, unknown>): Promise<McpCallResult> {
    await this.ready;
    if (!this.client) throw new Error(`MCP server "${this.config.name}" is not running.`);
    let result: Awaited<ReturnType<Client["callTool"]>>;
    try {
      result = await this.client.callTool({ name: tool, arguments: args }, undefined, { timeout: this.callTimeoutMs });
    } catch (err) {
      if (err instanceof McpError && NOT_RUN.includes(err.code)) throw err;
      // Giving up doesn't stop the server: it can still finish the call.
      throw new OutcomeUnknownError(`MCP server "${this.config.name}" gave no answer (${err instanceof Error ? err.message : String(err)}).`);
    }
    const parts = (result.content ?? []) as Array<{ type: string; text?: string; mimeType?: string; data?: string; resource?: { mimeType?: string; blob?: string } }>;
    const images = parts.filter((p) => p.type === "image").map((p) => Buffer.from(p.data ?? "", "base64"));
    const pdf = parts.find((p) => p.resource?.mimeType === "application/pdf")?.resource?.blob;
    const text = parts
      .filter((p) => p.type !== "image")
      .map((p) => (p.type === "text" ? (p.text ?? "") : `[${p.type}${p.mimeType ? ` ${p.mimeType}` : ""} omitted]`))
      .join("\n");
    // The server says so when it couldn't find out whether the call took effect.
    if (result.isError && result._meta?.outcome === "unknown") throw new OutcomeUnknownError(text);
    return { text, ...(images.length > 0 ? { images } : {}), ...(pdf ? { pdf: Buffer.from(pdf, "base64") } : {}), isError: result.isError === true };
  }

  /** Asks the server what a call would do. Nothing happens until `run`, which also proves the approval. */
  async prepare(tool: string, args: Record<string, unknown>): Promise<PreparedAction> {
    let result: McpCallResult;
    try {
      result = await this.call(PREPARE_TOOL, { tool, args });
    } catch (err) {
      // Not an unknown outcome: preparing changes nothing.
      throw new Error(`This call could not be prepared, so it did not run. ${err instanceof Error ? err.message : String(err)}`);
    }
    if (result.isError) throw new ToolError(result.text);
    const { action_id, expires_at, preview, recipients } = JSON.parse(result.text) as {
      action_id: string;
      expires_at: number;
      preview: ActionPreview;
      recipients: string[];
    };
    const signature = createHmac("sha256", Buffer.from(this.approvalKey, "hex")).update(action_id).digest("hex");
    return { preview, recipients, expiresAt: expires_at, run: () => this.call(tool, { ...args, approval: { action_id, signature } }) };
  }

  async stop(): Promise<void> {
    this.stopping = true;
    try {
      // Closing stdin lets the server shut down its own resources (e.g. the browser).
      await this.client?.close();
    } catch {
      /* already gone */
    }
  }

  /** Last resort on process exit: kill the whole process tree (npx.cmd → node → browser). */
  killTree(): void {
    const pid = this.pid;
    if (!pid) return;
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } else {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  }
}

/** Starts and owns all configured MCP servers. */
export class McpManager {
  private servers: McpServer[];

  constructor(configs: McpServerConfig[], callTimeoutMs = CALL_TIMEOUT_MS) {
    this.servers = configs.map((c) => new McpServer(c, callTimeoutMs));
  }

  /** Start every server. A server that fails to start is reported and skipped. */
  async startAll(): Promise<{ started: string[]; failed: Array<{ server: string; error: string }> }> {
    const started: string[] = [];
    const failed: Array<{ server: string; error: string }> = [];
    await Promise.all(
      this.servers.map(async (s) => {
        try {
          await s.start();
          started.push(s.config.name);
          audit("mcp_server", { server: s.config.name, action: "started", tools: s.tools.map((t) => t.name) });
        } catch (err) {
          // What the server itself said is more useful than "Connection closed".
          const error = [err instanceof Error ? err.message : String(err), ...s.stderrTail.slice(-2)].join(" | ");
          failed.push({ server: s.config.name, error });
          audit("mcp_server", { server: s.config.name, action: "start_failed", error });
          await s.stop();
          s.killTree();
        }
      }),
    );
    this.servers = this.servers.filter((s) => started.includes(s.config.name));
    // If we exit without a clean shutdown (Ctrl+C, crash), don't leave servers or browsers behind.
    process.once("exit", () => this.servers.forEach((s) => s.killTree()));
    // A console Ctrl+C / termination also hits the server processes: that's shutdown, not a crash.
    for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"] as const) {
      process.once(signal, () => this.servers.forEach((s) => s.markStopping()));
    }
    return { started, failed };
  }

  tools(): McpToolInfo[] {
    return this.servers.flatMap((s) => s.tools);
  }

  private server(name: string): McpServer {
    const s = this.servers.find((x) => x.config.name === name);
    if (!s) throw new Error(`MCP server "${name}" is not running.`);
    return s;
  }

  async call(server: string, tool: string, args: Record<string, unknown>): Promise<McpCallResult> {
    return this.server(server).call(tool, args);
  }

  async prepare(server: string, tool: string, args: Record<string, unknown>): Promise<PreparedAction> {
    return this.server(server).prepare(tool, args);
  }

  /** Clean shutdown: close every server, then kill anything that didn't exit. */
  async shutdown(): Promise<void> {
    const servers = this.servers;
    await Promise.race([
      Promise.all(servers.map((s) => s.stop())),
      new Promise((r) => setTimeout(r, 5000)),
    ]);
    servers.forEach((s) => s.killTree());
    this.servers = [];
  }
}
