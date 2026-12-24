import fs from "node:fs";
import path from "node:path";
import { ConfigError, PROJECT_ROOT } from "../config.ts";

export interface McpServerConfig {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  /**
   * Name of the environment variable in which this server expects its approval key. The app makes a new key
   * for every start and signs with it what the user approved, so the server can refuse everything else.
   */
  approvalKeyEnv?: string;
  enabled: boolean;
}

export const MCP_CONFIG_FILE = path.join(PROJECT_ROOT, "mcp.config.json");

/** Server names become tool-name prefixes (`<server>__<tool>`), so keep them simple. */
const NAME_PATTERN = /^[a-zA-Z0-9-]{1,32}$/;

/**
 * Replace `${VAR}` and `${VAR:-default}` with values from process.env (after .env is loaded).
 * Only these placeholders are expanded; nothing is passed through a shell.
 */
function expand(value: string, problems: string[], where: string): string {
  return value.replace(/\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/gi, (_m, name: string, fallback?: string) => {
    const v = process.env[name]?.trim();
    if (v) return v;
    if (fallback !== undefined) return fallback;
    problems.push(`${where}: environment variable ${name} is not set.`);
    return "";
  });
}

/** Read mcp.config.json. A missing file means "no MCP servers". */
export function loadMcpConfig(file = MCP_CONFIG_FILE): McpServerConfig[] {
  if (!fs.existsSync(file)) return [];

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new ConfigError(`${path.basename(file)} is not valid JSON: ${(err as Error).message}`);
  }

  const list = (raw as { servers?: unknown })?.servers;
  if (!Array.isArray(list)) throw new ConfigError(`${path.basename(file)} must have a "servers" array.`);

  const problems: string[] = [];
  const seen = new Set<string>();
  const servers: McpServerConfig[] = [];

  for (const [i, entry] of list.entries()) {
    const where = `servers[${i}]`;
    const e = entry as Partial<Record<keyof McpServerConfig, unknown>>;
    if (typeof e.name !== "string" || !NAME_PATTERN.test(e.name)) {
      problems.push(`${where}: "name" must be letters, digits or '-' (max 32).`);
      continue;
    }
    if (seen.has(e.name)) problems.push(`${where}: duplicate server name "${e.name}".`);
    seen.add(e.name);
    if (typeof e.command !== "string" || !e.command) problems.push(`${where}: "command" is required.`);
    if (e.args !== undefined && !(Array.isArray(e.args) && e.args.every((a) => typeof a === "string"))) {
      problems.push(`${where}: "args" must be an array of strings.`);
    }
    if (e.env !== undefined && (typeof e.env !== "object" || e.env === null || Array.isArray(e.env))) {
      problems.push(`${where}: "env" must be an object of strings.`);
    }
    if (e.approvalKeyEnv !== undefined && !(typeof e.approvalKeyEnv === "string" && /^[A-Z0-9_]+$/.test(e.approvalKeyEnv))) {
      problems.push(`${where}: "approvalKeyEnv" must be the name of an environment variable.`);
    }
    const enabled = e.enabled ?? true;
    if (typeof enabled !== "boolean") problems.push(`${where}: "enabled" must be true or false.`);
    if (!enabled) continue;

    servers.push({
      name: e.name,
      command: expand(String(e.command ?? ""), problems, where),
      args: ((e.args as string[] | undefined) ?? []).map((a) => expand(a, problems, where)),
      env: Object.fromEntries(
        Object.entries((e.env as Record<string, unknown> | undefined) ?? {}).map(([k, v]) => [k, expand(String(v), problems, where)]),
      ),
      approvalKeyEnv: e.approvalKeyEnv as string | undefined,
      enabled: true,
    });
  }

  if (problems.length > 0) {
    throw new ConfigError(`Problems in ${path.basename(file)}:\n` + problems.map((p) => `  - ${p}`).join("\n"));
  }
  return servers;
}
