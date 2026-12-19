import { getGraphClient } from "../../m365/auth.ts";
import type { Tool } from "../registry.ts";
import { calendarListTool } from "./calendar.ts";
import type { GetClient } from "./graph.ts";
import { mailReadTool, mailSearchTool } from "./mail.ts";
import { teamsListChatsTool, teamsReadChatTool } from "./teams.ts";

/** All Microsoft 365 tools. Read-only for now. */
export function m365Tools(getClient: GetClient = getGraphClient): Tool[] {
  return [
    mailSearchTool(getClient),
    mailReadTool(getClient),
    calendarListTool(getClient),
    teamsListChatsTool(getClient),
    teamsReadChatTool(getClient),
  ];
}
