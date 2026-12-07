import { ToolError, type Tool } from "../registry.ts";
import { addDays, dateOnly, formatLocal, oneLine, parseDate, untrusted } from "./content.ts";
import { graphGet, person, type GetClient } from "./graph.ts";

const MAX_EVENTS = 50;
const MAX_RANGE_DAYS = 31;
const MAX_ATTENDEES_SHOWN = 10;

interface GraphDateTime {
  dateTime?: string;
  timeZone?: string;
}

interface GraphEvent {
  subject?: string | null;
  start?: GraphDateTime;
  end?: GraphDateTime;
  isAllDay?: boolean;
  isCancelled?: boolean;
  location?: { displayName?: string | null };
  organizer?: { emailAddress?: { name?: string | null; address?: string | null } };
  attendees?: { emailAddress?: { name?: string | null; address?: string | null }; status?: { response?: string } }[];
}

export function calendarListTool(getClient: GetClient): Tool {
  return {
    name: "calendar_list",
    description:
      "List events in the user's Outlook calendar between two dates (inclusive), in local time. " +
      "Defaults to today through 7 days from now. Returns subject, start, end, location, organizer and attendees. " +
      `Range is limited to ${MAX_RANGE_DAYS} days.`,
    risk: "read",
    parameters: {
      type: "object",
      properties: {
        start_date: { type: "string", description: "First day (YYYY-MM-DD). Default: today." },
        end_date: { type: "string", description: "Last day, inclusive (YYYY-MM-DD). Default: start_date + 7 days." },
      },
    },
    async run(args) {
      const today = new Date();
      const start = parseDate(args.start_date, "start_date") ?? new Date(today.getFullYear(), today.getMonth(), today.getDate());
      const lastDay = parseDate(args.end_date, "end_date") ?? addDays(start, 7);
      if (lastDay < start) throw new ToolError("end_date must be on or after start_date.");
      const end = addDays(lastDay, 1); // exclusive
      if ((end.getTime() - start.getTime()) / 86_400_000 > MAX_RANGE_DAYS) {
        throw new ToolError(`The date range is too long. Use at most ${MAX_RANGE_DAYS} days.`);
      }

      const result = await graphGet<{ value: GraphEvent[]; "@odata.nextLink"?: string }>(getClient, {
        endpoint: "GET /me/calendarView",
        scope: "Calendars.Read",
        build: (c) =>
          c
            .api("/me/calendarView")
            .query({ startDateTime: start.toISOString(), endDateTime: end.toISOString() })
            .select("subject,start,end,isAllDay,isCancelled,location,organizer,attendees")
            .orderby("start/dateTime")
            .top(MAX_EVENTS),
      });

      const events = result.value ?? [];
      const range = `${dateOnly(start)} to ${dateOnly(lastDay)}`;
      if (events.length === 0) return `No events from ${range}.`;

      const lines = events.map((e, i) => {
        const allDay = e.isAllDay === true;
        const when = allDay
          ? `${formatLocal(e.start?.dateTime, e.start?.timeZone, false)} (all day)`
          : `${formatLocal(e.start?.dateTime, e.start?.timeZone)} → ${formatLocal(e.end?.dateTime, e.end?.timeZone)}`;
        const attendees = e.attendees ?? [];
        const shown = attendees
          .slice(0, MAX_ATTENDEES_SHOWN)
          .map((a) => `${person(a)}${a.status?.response && a.status.response !== "none" ? ` (${a.status.response})` : ""}`);
        if (attendees.length > MAX_ATTENDEES_SHOWN) shown.push(`and ${attendees.length - MAX_ATTENDEES_SHOWN} more`);
        return [
          `[${i + 1}] ${e.isCancelled ? "[CANCELLED] " : ""}${oneLine(e.subject, 200) || "(no subject)"}`,
          `    when: ${when}`,
          `    location: ${oneLine(e.location?.displayName, 150) || "-"}`,
          `    organizer: ${person(e.organizer)}`,
          `    attendees: ${shown.join(", ") || "-"}`,
        ].join("\n");
      });

      const more = result["@odata.nextLink"] ? `\n(More than ${MAX_EVENTS} events; only the first ${MAX_EVENTS} are shown. Use a shorter range.)` : "";
      return `${events.length} event(s) from ${range} (times are local):\n${untrusted("calendar", lines.join("\n"))}${more}`;
    },
  };
}
