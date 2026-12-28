import type { Env } from "./types";

export const DEFAULT_TIMEZONE = "Asia/Jakarta";

/** Resolves the configured IANA timezone, falling back to the default. */
export function resolveTimeZone(env: Env): string {
  const tz = env.TIMEZONE?.trim();
  return tz ? tz : DEFAULT_TIMEZONE;
}

/** Short zone label (e.g. "WIB", "GMT+7") for headings. */
export function zoneLabel(timeZone: string, date: Date = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      timeZoneName: "short",
    }).formatToParts(date);
    return parts.find((p) => p.type === "timeZoneName")?.value ?? timeZone;
  } catch {
    return timeZone;
  }
}

/**
 * Returns the UTC offset for a timezone at a given instant as "±HH:MM"
 * (e.g. "+07:00"), used when building offset-bearing ISO timestamps.
 */
export function timeZoneOffset(timeZone: string, date: Date = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      timeZoneName: "longOffset",
    }).formatToParts(date);
    const name = parts.find((p) => p.type === "timeZoneName")?.value ?? "";
    const match = name.match(/GMT([+-])(\d{1,2})(?::?(\d{2}))?/);
    if (match) {
      const hours = match[2].padStart(2, "0");
      const minutes = match[3] ?? "00";
      return `${match[1]}${hours}:${minutes}`;
    }
  } catch {
    // Fall through to the numeric fallback below.
  }

  const offsetMinutes = timeZoneOffsetMinutes(timeZone, date);
  if (offsetMinutes === null) {
    return "+00:00";
  }
  const sign = offsetMinutes < 0 ? "-" : "+";
  const absMinutes = Math.abs(offsetMinutes);
  const hours = String(Math.floor(absMinutes / 60)).padStart(2, "0");
  const minutes = String(absMinutes % 60).padStart(2, "0");
  return `${sign}${hours}:${minutes}`;
}

function timeZoneOffsetMinutes(timeZone: string, date: Date): number | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).formatToParts(date);
    const get = (type: string): number =>
      Number(parts.find((p) => p.type === type)?.value ?? "0");
    const asUtc = Date.UTC(
      get("year"),
      get("month") - 1,
      get("day"),
      get("hour"),
      get("minute"),
      get("second"),
    );
    return Math.round((asUtc - date.getTime()) / 60_000);
  } catch {
    return null;
  }
}
