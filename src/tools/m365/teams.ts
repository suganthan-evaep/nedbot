import type { Tool } from "../registry.ts";
import { checkId, formatLocal, htmlToText, oneLine, truncate, untrusted } from "./content.ts";
import { graphGet, isBadRequest, type GetClient } from "./graph.ts";

const MAX_CHATS = 20;
const MAX_MESSAGES = 20;
const MAX_MEMBERS_SHOWN = 6;
const MAX_MESSAGE_CHARS = 800;
const MAX_TOTAL_CHARS = 6000;

// Note: Graph does not support $select on /me/chats or chat messages
// ("other OData query parameters are not currently supported"), so these calls use $top/$orderby only.

interface GraphChat {
  id: string;
  topic?: string | null;
  chatType?: string;
  lastUpdatedDateTime?: string;
  members?: { displayName?: string | null }[];
}

interface GraphChatMessage {
  messageType?: string;
  createdDateTime?: string;
  deletedDateTime?: string | null;
  from?: { user?: { displayName?: string | null } | null; application?: { displayName?: string | null } | null } | null;
  body?: { contentType?: string; content?: string | null };
  attachments?: unknown[];
}

export function teamsListChatsTool(getClient: GetClient): Tool {
  return {
    name: "teams_list_chats",
    description:
      `List the user's ${MAX_CHATS} most recent Microsoft Teams chats (1:1, group and meeting chats) ` +
      "with id, topic or member names, and last-updated time. Use teams_read_chat with an id to read messages.",
    risk: "read",
    parameters: { type: "object", properties: {} },
    async run() {
      let chats: GraphChat[];
      try {
        const result = await graphGet<{ value: GraphChat[] }>(getClient, {
          endpoint: "GET /me/chats",
          scope: "Chat.Read",
          build: (c) =>
            c
              .api("/me/chats")
              .expand("members,lastMessagePreview")
              .orderby("lastMessagePreview/createdDateTime desc")
              .top(MAX_CHATS),
        });
        chats = result.value ?? [];
      } catch (err) {
        if (!isBadRequest(err)) throw err;
        // Fallback if Graph refuses the combined $expand: get members only and sort here.
        const result = await graphGet<{ value: GraphChat[] }>(getClient, {
          endpoint: "GET /me/chats (fallback)",
          scope: "Chat.Read",
          build: (c) => c.api("/me/chats").expand("members").top(50),
        });
        chats = (result.value ?? [])
          .sort((a, b) => (b.lastUpdatedDateTime ?? "").localeCompare(a.lastUpdatedDateTime ?? ""))
          .slice(0, MAX_CHATS);
      }

      if (chats.length === 0) return "No Teams chats found.";

      const blocks = chats.slice(0, MAX_CHATS).map((chat, i) => {
        const names = (chat.members ?? []).map((m) => oneLine(m.displayName, 60)).filter(Boolean);
        const shown = names.slice(0, MAX_MEMBERS_SHOWN).join(", ") + (names.length > MAX_MEMBERS_SHOWN ? ` +${names.length - MAX_MEMBERS_SHOWN} more` : "");
        return [
          `[${i + 1}] id: ${chat.id}`,
          `type: ${chat.chatType ?? "?"}, last updated: ${formatLocal(chat.lastUpdatedDateTime)}`,
          untrusted("teams", [`topic: ${oneLine(chat.topic, 150) || "(none)"}`, `members: ${shown || "?"}`].join("\n")),
        ].join("\n");
      });
      return `${blocks.length} chat(s), most recent first:\n\n${blocks.join("\n\n")}`;
    },
  };
}

export function teamsReadChatTool(getClient: GetClient): Tool {
  return {
    name: "teams_read_chat",
    description:
      `Read the ${MAX_MESSAGES} most recent messages in one Teams chat, oldest first, as plain text. ` +
      "Needs a chat id from teams_list_chats.",
    risk: "read",
    parameters: {
      type: "object",
      properties: {
        chat_id: { type: "string", description: "The chat id from teams_list_chats." },
      },
      required: ["chat_id"],
    },
    async run(args) {
      const chatId = checkId(args.chat_id, "chat_id");
      const result = await graphGet<{ value: GraphChatMessage[] }>(getClient, {
        endpoint: "GET /me/chats/{id}/messages",
        scope: "Chat.Read",
        build: (c) =>
          c.api(`/me/chats/${encodeURIComponent(chatId)}/messages`).orderby("createdDateTime desc").top(MAX_MESSAGES),
      });

      const messages = (result.value ?? []).slice(0, MAX_MESSAGES).reverse(); // oldest first
      if (messages.length === 0) return "No messages in this chat.";

      const lines = messages.map((m) => {
        const when = formatLocal(m.createdDateTime);
        if (m.messageType && m.messageType !== "message") return `[${when}] (system event: ${m.messageType})`;
        const sender = oneLine(m.from?.user?.displayName ?? m.from?.application?.displayName, 60) || "unknown";
        if (m.deletedDateTime) return `[${when}] ${sender}: (deleted)`;
        const raw = m.body?.content ?? "";
        let text = m.body?.contentType?.toLowerCase() === "html" ? htmlToText(raw) : raw.trim();
        if (m.attachments?.length) text += ` [${m.attachments.length} attachment(s) not shown]`;
        return `[${when}] ${sender}: ${truncate(text || "(empty)", MAX_MESSAGE_CHARS)}`;
      });

      // Keep the most recent part if the whole chat is too long.
      let body = lines.join("\n");
      if (body.length > MAX_TOTAL_CHARS) body = `…[older messages trimmed]\n${body.slice(-MAX_TOTAL_CHARS)}`;
      return `${messages.length} message(s), oldest first (times are local):\n${untrusted("teams", body)}`;
    },
  };
}
