import { ToolError, type Tool } from "../registry.ts";
import { addDays, checkId, dateOnly, formatLocal, htmlToText, oneLine, parseDate, truncate, untrusted } from "./content.ts";
import { graphGet, person, type GetClient } from "./graph.ts";

const MAX_RESULTS = 10;
const MAX_BODY_CHARS = 4000;

interface GraphEmailAddress {
  emailAddress?: { name?: string | null; address?: string | null };
}

interface MessageSummary {
  id: string;
  subject?: string | null;
  from?: GraphEmailAddress | null;
  receivedDateTime?: string | null;
  bodyPreview?: string | null;
}

interface MessageFull extends MessageSummary {
  toRecipients?: GraphEmailAddress[];
  ccRecipients?: GraphEmailAddress[];
  hasAttachments?: boolean;
  body?: { contentType?: string; content?: string | null };
}

/** A KQL term. Quotes and backslashes are removed; phrases with spaces get (escaped) quotes. */
function kqlTerm(value: string): string {
  const clean = value.replace(/["\\]/g, " ").replace(/\s+/g, " ").trim();
  return /\s/.test(clean) ? `\\"${clean}\\"` : clean;
}

export function mailSearchTool(getClient: GetClient): Tool {
  return {
    name: "mail_search",
    description:
      "Search the user's Outlook mailbox (all folders). Filter by free-text query, sender and/or received date range. " +
      `Returns up to ${MAX_RESULTS} messages, newest first, with id, sender, subject, received date and a short preview. ` +
      "With no filters it returns the latest messages. Use mail_read with an id to read a full message.",
    risk: "read",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words to search for in subject, body and sender." },
        from: { type: "string", description: "Sender name or email address." },
        from_date: { type: "string", description: "Only mail received on or after this date (YYYY-MM-DD)." },
        to_date: { type: "string", description: "Only mail received on or before this date (YYYY-MM-DD)." },
      },
    },
    async run(args) {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      const from = typeof args.from === "string" ? args.from.trim() : "";
      const fromDate = parseDate(args.from_date, "from_date");
      const toDate = parseDate(args.to_date, "to_date");
      if (fromDate && toDate && fromDate > toDate) throw new ToolError("from_date must be on or before to_date.");
      const endExclusive = toDate ? addDays(toDate, 1) : undefined;

      const select = "id,from,subject,receivedDateTime,bodyPreview";
      let result: { value: MessageSummary[] };

      if (query || from) {
        // Graph doesn't allow $search together with $filter on messages, so dates go into the KQL too.
        const terms: string[] = [];
        if (query) terms.push(kqlTerm(query));
        if (from) terms.push(`from:${kqlTerm(from)}`);
        if (fromDate) terms.push(`received>=${dateOnly(fromDate)}`);
        if (endExclusive) terms.push(`received<${dateOnly(endExclusive)}`);
        const search = `"${terms.join(" AND ")}"`;
        result = await graphGet(getClient, {
          endpoint: "GET /me/messages ($search)",
          scope: "Mail.Read",
          build: (c) => c.api("/me/messages").search(search).select(select).top(MAX_RESULTS),
        });
      } else {
        const filters: string[] = [];
        if (fromDate) filters.push(`receivedDateTime ge ${fromDate.toISOString()}`);
        if (endExclusive) filters.push(`receivedDateTime lt ${endExclusive.toISOString()}`);
        result = await graphGet(getClient, {
          endpoint: "GET /me/messages",
          scope: "Mail.Read",
          build: (c) => {
            const req = c.api("/me/messages").select(select).orderby("receivedDateTime desc").top(MAX_RESULTS);
            return filters.length > 0 ? req.filter(filters.join(" and ")) : req;
          },
        });
      }

      const messages = (result.value ?? []).slice(0, MAX_RESULTS);
      if (messages.length === 0) return "No messages found.";

      const blocks = messages.map((m, i) =>
        [
          `[${i + 1}] id: ${m.id}`,
          `received: ${formatLocal(m.receivedDateTime)}`,
          untrusted(
            "email",
            [`from: ${person(m.from)}`, `subject: ${oneLine(m.subject, 200) || "(no subject)"}`, `preview: ${oneLine(m.bodyPreview, 200)}`].join("\n"),
          ),
        ].join("\n"),
      );
      return `Found ${messages.length} message(s):\n\n${blocks.join("\n\n")}`;
    },
  };
}

export function mailReadTool(getClient: GetClient): Tool {
  return {
    name: "mail_read",
    description:
      "Read one email by its id (from mail_search). Returns sender, recipients, subject, date and the body as plain text " +
      `(trimmed to about ${MAX_BODY_CHARS} characters). Attachments are not read.`,
    risk: "read",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "The message id returned by mail_search." },
      },
      required: ["id"],
    },
    async run(args) {
      const id = checkId(args.id, "id");
      const m = await graphGet<MessageFull>(getClient, {
        endpoint: "GET /me/messages/{id}",
        scope: "Mail.Read",
        // Single item: $select only ($top does not apply to one item).
        build: (c) =>
          c
            .api(`/me/messages/${encodeURIComponent(id)}`)
            .select("id,subject,from,toRecipients,ccRecipients,receivedDateTime,hasAttachments,body"),
      });

      const raw = m.body?.content ?? "";
      const text = m.body?.contentType?.toLowerCase() === "html" ? htmlToText(raw) : raw.trim();
      const list = (people?: GraphEmailAddress[]) => (people?.length ? people.map(person).join(", ") : "-");

      return [
        `Message id: ${m.id}`,
        `Received: ${formatLocal(m.receivedDateTime)}`,
        `Has attachments: ${m.hasAttachments ? "yes (not read)" : "no"}`,
        untrusted(
          "email",
          [
            `From: ${person(m.from)}`,
            `To: ${list(m.toRecipients)}`,
            `Cc: ${list(m.ccRecipients)}`,
            `Subject: ${oneLine(m.subject, 300) || "(no subject)"}`,
            "",
            truncate(text, MAX_BODY_CHARS) || "(empty body)",
          ].join("\n"),
        ),
      ].join("\n");
    },
  };
}
