import { sanitizePlainText } from "./gmail";
import { accountIdList, ACCOUNT_IDS } from "./accounts";
import {
  DEFAULT_GOOGLE_ACCOUNT,
  GOOGLE_ACCOUNTS,
  googleApiJson,
  normalizeGoogleAccount,
  type GoogleAccount,
} from "./google-auth";
import type { ToolRegistry } from "./llm";
import type { Env } from "./types";
import { resolveTimeZone, timeZoneOffset, zoneLabel } from "./time";

const CALENDAR_PRIMARY_BASE =
  "https://www.googleapis.com/calendar/v3/calendars/primary";
const WORKDAY_START_HOUR = "08:00:00";
const WORKDAY_END_HOUR = "21:00:00";
const MAX_EVENT_DESCRIPTION_CHARS = 150;

interface CalendarEventTime {
  dateTime?: string;
  date?: string;
  timeZone?: string;
}

interface CalendarEventResource {
  id: string;
  summary?: string;
  description?: string;
  location?: string;
  status?: string;
  transparency?: "opaque" | "transparent";
  htmlLink?: string;
  start?: CalendarEventTime;
  end?: CalendarEventTime;
}

interface CalendarListResponse {
  items?: CalendarEventResource[];
}

export interface CalendarEventSummary {
  account: GoogleAccount;
  id: string;
  summary: string;
  description?: string;
  start: string;
  end: string;
  location?: string;
  status?: string;
}

export interface FreeSlot {
  start: string;
  end: string;
  startIso: string;
  endIso: string;
  durationMinutes: number;
}

function getLocalDateString(
  timeZone: string,
  date: Date = new Date(),
): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

/**
 * Returns the day's start and end ISO timestamps in the configured timezone.
 */
export function getLocalDayBounds(
  timeZone: string,
  dateStr: string = getLocalDateString(timeZone),
): {
  timeMin: string;
  timeMax: string;
} {
  const offset = timeZoneOffset(timeZone);
  return {
    timeMin: `${dateStr}T00:00:00${offset}`,
    timeMax: `${dateStr}T23:59:59${offset}`,
  };
}

/**
 * Ensures an ISO datetime string carries a timezone offset (defaults to the
 * configured timezone's current offset).
 */
function normalizeDateTime(value: string, timeZone: string): string {
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return `${trimmed}T00:00:00${timeZoneOffset(timeZone)}`;
  }
  if (/[zZ]|[+-]\d{2}:\d{2}$/.test(trimmed)) {
    return trimmed;
  }
  return `${trimmed}${timeZoneOffset(timeZone)}`;
}

function formatLocalTimeLabel(epochMs: number, timeZone: string): string {
  const date = new Date(epochMs);
  const timeStr = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
  return `${timeStr} ${zoneLabel(timeZone, date)}`;
}

function toLocalIso(epochMs: number, timeZone: string): string {
  const date = new Date(epochMs);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date);

  const get = (type: string) =>
    parts.find((p) => p.type === type)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}${timeZoneOffset(timeZone, date)}`;
}

function clampMaxResults(raw: unknown, fallback = 20): number {
  const parsed = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(50, Math.floor(parsed));
}

async function fetchCalendarItems(
  env: Env,
  account: GoogleAccount,
  timeMin: string,
  timeMax: string,
  maxResults = 25,
  timeZone: string = resolveTimeZone(env),
): Promise<CalendarEventResource[]> {
  const params = new URLSearchParams({
    timeMin,
    timeMax,
    singleEvents: "true",
    orderBy: "startTime",
    timeZone,
    maxResults: String(clampMaxResults(maxResults, 25)),
  });

  const data = await googleApiJson<CalendarListResponse>(
    env,
    account,
    `${CALENDAR_PRIMARY_BASE}/events?${params.toString()}`,
  );

  return data.items ?? [];
}

/**
 * Lists calendar events within a time range in the configured timezone
 * (defaults to today).
 */
export async function listCalendarEvents(
  env: Env,
  options: {
    account?: GoogleAccount;
    timeMin?: string;
    timeMax?: string;
    maxResults?: number;
  } = {},
): Promise<CalendarEventSummary[]> {
  const account = options.account ?? DEFAULT_GOOGLE_ACCOUNT;
  const timeZone = resolveTimeZone(env);
  const defaults = getLocalDayBounds(timeZone);
  const timeMin = options.timeMin
    ? normalizeDateTime(options.timeMin, timeZone)
    : defaults.timeMin;
  const timeMax = options.timeMax
    ? normalizeDateTime(options.timeMax, timeZone)
    : defaults.timeMax;

  const items = await fetchCalendarItems(
    env,
    account,
    timeMin,
    timeMax,
    options.maxResults,
    timeZone,
  );

  return items.map((item) => {
    const cleanDescription = item.description
      ? sanitizePlainText(item.description, MAX_EVENT_DESCRIPTION_CHARS)
      : "";
    return {
      account,
      id: item.id,
      summary: item.summary ?? "(untitled event)",
      ...(cleanDescription ? { description: cleanDescription } : {}),
      start: item.start?.dateTime ?? item.start?.date ?? "",
      end: item.end?.dateTime ?? item.end?.date ?? "",
      location: item.location,
      status: item.status,
    };
  });
}

async function createCalendarEvent(
  env: Env,
  input: {
    account?: GoogleAccount;
    summary: string;
    startTime: string;
    endTime: string;
    description?: string;
    location?: string;
  },
) {
  const account = input.account ?? DEFAULT_GOOGLE_ACCOUNT;
  const timeZone = resolveTimeZone(env);
  const payload: Record<string, unknown> = {
    summary: input.summary,
    start: {
      dateTime: normalizeDateTime(input.startTime, timeZone),
      timeZone,
    },
    end: {
      dateTime: normalizeDateTime(input.endTime, timeZone),
      timeZone,
    },
  };

  if (input.description) payload.description = input.description;
  if (input.location) payload.location = input.location;

  const created = await googleApiJson<CalendarEventResource>(
    env,
    account,
    `${CALENDAR_PRIMARY_BASE}/events`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );

  return {
    account,
    id: created.id,
    summary: created.summary,
    start: created.start?.dateTime ?? created.start?.date ?? "",
    end: created.end?.dateTime ?? created.end?.date ?? "",
    location: created.location,
    htmlLink: created.htmlLink,
    status: "event_created",
  };
}

/**
 * Computes available free blocks between 08:00 and 21:00 local time for a given
 * date across one or all configured Google accounts.
 */
async function checkFreeSlots(
  env: Env,
  dateInput?: string,
  accountScope: GoogleAccount | "all" = "all",
): Promise<{
  date: string;
  timezone: string;
  accountsChecked: GoogleAccount[];
  freeSlots: FreeSlot[];
}> {
  const timeZone = resolveTimeZone(env);
  const dateStr =
    dateInput && /^\d{4}-\d{2}-\d{2}$/.test(dateInput.trim())
      ? dateInput.trim()
      : getLocalDateString(timeZone);

  const anchor = new Date(`${dateStr}T12:00:00Z`);
  const offset = timeZoneOffset(timeZone, anchor);
  const windowStartIso = `${dateStr}T${WORKDAY_START_HOUR}${offset}`;
  const windowEndIso = `${dateStr}T${WORKDAY_END_HOUR}${offset}`;
  const windowStartMs = Date.parse(windowStartIso);
  const windowEndMs = Date.parse(windowEndIso);

  const accountsChecked: GoogleAccount[] =
    accountScope === "all" ? [...GOOGLE_ACCOUNTS] : [accountScope];

  const itemsByAccount = await Promise.all(
    accountsChecked.map((acc) =>
      fetchCalendarItems(env, acc, windowStartIso, windowEndIso, 50, timeZone),
    ),
  );

  const busyIntervals: Array<{ startMs: number; endMs: number }> = [];
  for (const items of itemsByAccount) {
    for (const item of items) {
      if (item.status === "cancelled" || item.transparency === "transparent") {
        continue;
      }
      const rawStart = item.start?.dateTime;
      const rawEnd = item.end?.dateTime;
      if (!rawStart || !rawEnd) {
        continue;
      }

      const startMs = Math.max(windowStartMs, Date.parse(rawStart));
      const endMs = Math.min(windowEndMs, Date.parse(rawEnd));
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
        busyIntervals.push({ startMs, endMs });
      }
    }
  }

  busyIntervals.sort((a, b) => a.startMs - b.startMs);

  const mergedBusy: Array<{ startMs: number; endMs: number }> = [];
  for (const interval of busyIntervals) {
    const last = mergedBusy[mergedBusy.length - 1];
    if (!last || interval.startMs > last.endMs) {
      mergedBusy.push({ ...interval });
    } else {
      last.endMs = Math.max(last.endMs, interval.endMs);
    }
  }

  const freeSlots: FreeSlot[] = [];
  let cursor = windowStartMs;

  for (const busy of mergedBusy) {
    if (busy.startMs > cursor) {
      freeSlots.push({
        start: formatLocalTimeLabel(cursor, timeZone),
        end: formatLocalTimeLabel(busy.startMs, timeZone),
        startIso: toLocalIso(cursor, timeZone),
        endIso: toLocalIso(busy.startMs, timeZone),
        durationMinutes: Math.round((busy.startMs - cursor) / 60_000),
      });
    }
    cursor = Math.max(cursor, busy.endMs);
  }

  if (cursor < windowEndMs) {
    freeSlots.push({
      start: formatLocalTimeLabel(cursor, timeZone),
      end: formatLocalTimeLabel(windowEndMs, timeZone),
      startIso: toLocalIso(cursor, timeZone),
      endIso: toLocalIso(windowEndMs, timeZone),
      durationMinutes: Math.round((windowEndMs - cursor) / 60_000),
    });
  }

  return {
    date: dateStr,
    timezone: timeZone,
    accountsChecked,
    freeSlots,
  };
}

const accountSchemaProperty = {
  type: "string",
  enum: [...GOOGLE_ACCOUNTS],
  description: `Which Google account to use (${accountIdList()}). Defaults to '${DEFAULT_GOOGLE_ACCOUNT}'.`,
};

export const calendarTools: ToolRegistry = {
  list_calendar_events: {
    definition: {
      type: "function",
      function: {
        name: "list_calendar_events",
        description: `List Google Calendar events in your configured local timezone for a specific account (${accountIdList()}). Returns event summaries, start/end times, locations, and status.`,
        parameters: {
          type: "object",
          properties: {
            account: accountSchemaProperty,
            timeMin: {
              type: "string",
              description:
                "Start ISO 8601 string with the local UTC offset (e.g. '2026-12-02T00:00:00+07:00'). Defaults to start of today in your local timezone.",
            },
            timeMax: {
              type: "string",
              description:
                "End ISO 8601 string with the local UTC offset (e.g. '2026-12-02T23:59:59+07:00'). Defaults to end of today in your local timezone.",
            },
          },
        },
      },
    },
    execute: async (args, env) => {
      const account = normalizeGoogleAccount(args.account);
      const events = await listCalendarEvents(env, {
        account,
        timeMin: typeof args.timeMin === "string" ? args.timeMin : undefined,
        timeMax: typeof args.timeMax === "string" ? args.timeMax : undefined,
      });
      return JSON.stringify(events);
    },
  },

  create_calendar_event: {
    definition: {
      type: "function",
      function: {
        name: "create_calendar_event",
        description: `Create a Google Calendar event in your configured local timezone on ${accountIdList()} (default '${DEFAULT_GOOGLE_ACCOUNT}').`,
        parameters: {
          type: "object",
          properties: {
            account: accountSchemaProperty,
            summary: {
              type: "string",
              description: "Title of the event.",
            },
            startTime: {
              type: "string",
              description:
                "Event start ISO 8601 datetime with the local UTC offset (e.g. '2026-12-03T09:00:00+07:00').",
            },
            endTime: {
              type: "string",
              description:
                "Event end ISO 8601 datetime with the local UTC offset (e.g. '2026-12-03T10:00:00+07:00').",
            },
            description: {
              type: "string",
              description: "Optional event description.",
            },
            location: {
              type: "string",
              description: "Optional event location or meeting link.",
            },
          },
          required: ["summary", "startTime", "endTime"],
        },
      },
    },
    execute: async (args, env) => {
      const summary = String(args.summary ?? "").trim();
      const startTime = String(args.startTime ?? "").trim();
      const endTime = String(args.endTime ?? "").trim();
      if (!summary || !startTime || !endTime) {
        return JSON.stringify({
          error: "summary, startTime, and endTime are required",
        });
      }

      const account = normalizeGoogleAccount(args.account);
      const created = await createCalendarEvent(env, {
        account,
        summary,
        startTime,
        endTime,
        description:
          typeof args.description === "string" ? args.description : undefined,
        location: typeof args.location === "string" ? args.location : undefined,
      });
      return JSON.stringify(created);
    },
  },

  check_free_slots: {
    definition: {
      type: "function",
      function: {
        name: "check_free_slots",
        description: `Check Google Calendar events on a given date in your local timezone and return available free blocks between 08:00 and 21:00 local time. Defaults to checking across all configured accounts (${accountIdList()}).`,
        parameters: {
          type: "object",
          properties: {
            account: {
              type: "string",
              enum: [...GOOGLE_ACCOUNTS, "all"],
              default: "all",
              description: `Account to check (${accountIdList()}, or 'all' for mutual free time). Defaults to 'all'.`,
            },
            date: {
              type: "string",
              description:
                "Target date in YYYY-MM-DD format (local time). Defaults to today.",
            },
          },
        },
      },
    },
    execute: async (args, env) => {
      const dateStr = typeof args.date === "string" ? args.date : undefined;
      const rawAccount =
        typeof args.account === "string" ? args.account.trim().toLowerCase() : "all";
      const scope: GoogleAccount | "all" = ACCOUNT_IDS.includes(rawAccount)
        ? rawAccount
        : "all";
      const result = await checkFreeSlots(env, dateStr, scope);
      return JSON.stringify(result);
    },
  },
};
