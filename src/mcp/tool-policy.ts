/**
 * Risk labels for MCP tools, keyed by "<server>__<tool>".
 *
 *   read      runs without asking
 *   write, send, interact   need approval for each call
 *   blocked   never runs
 *
 * Any tool NOT listed here is blocked, and a warning names it at startup. So when a
 * server update adds tools, nothing new runs until it gets a label here.
 * Run `npm run mcp:list` to see what each server reports.
 *
 * Playwright's `filename` argument (which writes files to disk) is never offered to the model.
 */
export type McpRisk = "read" | "write" | "send" | "interact" | "blocked";

/** A fixed label, or one that depends on the call's arguments. */
export type McpRule = McpRisk | ((args: Record<string, unknown>) => McpRisk);

/** Servers whose tools return private content. It stays out of the audit log. */
export const PRIVATE_SERVERS: ReadonlySet<string> = new Set(["m365"]);

/**
 * `read` tools that can still carry data out, e.g. inside a URL. They need approval once
 * private content or local files have been read in the conversation, so a malicious email
 * or page can't leak them.
 */
export const OUTBOUND_TOOLS: ReadonlySet<string> = new Set(["playwright__browser_navigate"]);

/** Tools that return one picture file. The app adds a `region` to them, so the model can zoom in. */
export const PICTURE_TOOLS: ReadonlySet<string> = new Set(["m365__mail_read_image", "m365__teams_read_image"]);

/** Tools that return one PDF, unopened. The app reads it and adds the arguments for that (see pdf-attachments.ts). */
export const PDF_TOOLS: ReadonlySet<string> = new Set(["m365__mail_read_pdf"]);

/**
 * Outlook and Teams on the web are off limits in the browser: there, sending a message is only a
 * click, so the approval prompt couldn't show who gets it or what it says. Subdomains are included.
 * `--blocked-origins` in mcp.config.json lists the same hosts, so Playwright doesn't load them either.
 */
export const MAIL_WEB_HOSTS: readonly string[] = [
  "outlook.office.com",
  "outlook.office365.com",
  "outlook.live.com",
  "outlook.cloud.microsoft",
  "teams.microsoft.com",
  "teams.live.com",
  "teams.cloud.microsoft",
];

export const MCP_TOOL_POLICY: Record<string, McpRule> = {
  // --- Playwright MCP (@playwright/mcp 0.0.86) ---------------------------------
  // read
  playwright__browser_navigate: "read", // see OUTBOUND_TOOLS
  playwright__browser_navigate_back: "read",
  playwright__browser_snapshot: "read",
  playwright__browser_find: "read",
  playwright__browser_take_screenshot: "read",
  playwright__browser_wait_for: "read",
  playwright__browser_console_messages: "read",

  // interact
  playwright__browser_click: "interact",
  playwright__browser_type: "interact",
  playwright__browser_fill_form: "interact",
  playwright__browser_select_option: "interact",
  playwright__browser_press_key: "interact",
  playwright__browser_hover: "interact",
  playwright__browser_drag: "interact",
  playwright__browser_handle_dialog: "interact",
  // One tool for list / new / close / select: listing is read, the rest need approval.
  playwright__browser_tabs: (args) => (args.action === "list" ? "read" : "interact"),

  // blocked (listed explicitly so they don't warn at startup)
  playwright__browser_evaluate: "blocked", // runs JavaScript in the page
  playwright__browser_run_code_unsafe: "blocked", // runs arbitrary code in the server process
  playwright__browser_file_upload: "blocked", // sends local files to a site
  playwright__browser_drop: "blocked", // drops local files / data onto the page
  playwright__browser_network_requests: "blocked", // can expose cookies and auth headers
  playwright__browser_network_request: "blocked",
  playwright__browser_close: "blocked",
  playwright__browser_resize: "blocked",
  playwright__browser_emulate_media: "blocked",

  // --- m365-mcp (../m365-mcp-server) -------------------------------------------
  // The write and send tools exist only if they are switched on in .env.
  m365__mail_search: "read",
  m365__mail_read: "read",
  m365__mail_read_image: "read",
  m365__mail_read_pdf: "read",
  m365__calendar_list: "read",
  m365__teams_list_chats: "read",
  m365__teams_read_chat: "read",
  m365__teams_read_image: "read",
  m365__mail_create_draft: "write",
  m365__mail_create_reply_draft: "write",
  m365__mail_send: "send",
  m365__mail_send_draft: "send",
  m365__teams_send_chat_message: "send",
  m365__prepare_action: "blocked", // the app calls it itself, to show what a call will do
};
