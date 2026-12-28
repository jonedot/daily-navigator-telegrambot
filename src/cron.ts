import {
  getLocalDayBounds,
  listCalendarEvents,
  type CalendarEventSummary,
} from "./calendar";
import {
  sanitizePlainText,
  searchEmails,
  type EmailSearchResult,
} from "./gmail";
import { accountLabelList } from "./accounts";
import { GOOGLE_ACCOUNTS, type GoogleAccount } from "./google-auth";
import { generateBriefingText } from "./llm";
import { escapeHtml, sendMessage, sendSafeTelegramReply } from "./telegram";
import type { Env } from "./types";
import { resolveTimeZone, zoneLabel } from "./time";
import { getWeatherReportForChat } from "./weather";

export const CRON_MORNING_BRIEFING = "0 0 * * *";
export const CRON_EVENING_RECAP = "0 13 * * *";

export type DigestMode = "morning" | "evening";

interface AccountDigestData {
  account: GoogleAccount;
  todayEvents: CalendarEventSummary[] | null;
  todayEventsError: string | null;
  tomorrowEvents: CalendarEventSummary[] | null;
  tomorrowEventsError: string | null;
  emails: EmailSearchResult[] | null;
  emailsError: string | null;
}

interface FormattedEventItem {
  account: GoogleAccount;
  summary: string;
  description?: string;
  location?: string;
  startLocal: string;
  endLocal: string;
  aheadOfRunTime: boolean;
}

interface FormattedEmailItem {
  account: GoogleAccount;
  subject: string;
  from: string;
  dateLocal: string;
  snippet: string;
  aheadOfRunTime: boolean;
}

function getLocalDateString(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function formatLocalDateLabel(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone,
    weekday: "long",
    year: "numeric",
    month: "short",
    day: "2-digit",
  }).format(date);
}

function formatLocalTimeOnly(isoOrDate: string, timeZone: string): string {
  const parsed = Date.parse(isoOrDate);
  if (!Number.isFinite(parsed)) return isoOrDate;
  const date = new Date(parsed);
  const timeStr = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
  return `${timeStr} ${zoneLabel(timeZone, date)}`;
}

function formatLocalDateTimeLabel(
  rawDate: string,
  timeZone: string,
): {
  label: string;
  epochMs: number | null;
} {
  const parsed = Date.parse(rawDate);
  if (!Number.isFinite(parsed)) {
    return { label: rawDate || "Unknown time", epochMs: null };
  }
  const date = new Date(parsed);
  const formatted = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
  return { label: `${formatted} ${zoneLabel(timeZone, date)}`, epochMs: parsed };
}

/**
 * Renders the local clock time of a run instant (e.g. "07:00") with its zone
 * label, so headings never hardcode a UTC-fixed hour.
 */
function formatLocalClock(epochMs: number, timeZone: string): string {
  const date = new Date(epochMs);
  const timeStr = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
  return `${timeStr} ${zoneLabel(timeZone, date)}`;
}

function getSettledError(result: PromiseSettledResult<unknown>): string | null {
  if (result.status === "fulfilled") return null;
  return result.reason instanceof Error
    ? result.reason.message
    : String(result.reason);
}

function isBirthdayEntry(...fields: Array<string | undefined>): boolean {
  const combined = fields.filter(Boolean).join(" ");
  if (!combined) return false;
  return /\b(birthdays?|b-?days?|ulang tahun|ultah)\b/i.test(combined);
}

function formatEventsForPrompt(
  events: CalendarEventSummary[] | null,
  runTimeMs: number,
  timeZone: string,
): FormattedEventItem[] | null {
  if (!events) return null;
  return events
    .filter((ev) => !isBirthdayEntry(ev.summary, ev.description))
    .map((ev) => {
      const startMs = Date.parse(ev.start);
      const aheadOfRunTime =
        Number.isFinite(startMs) && startMs > runTimeMs;
      return {
        account: ev.account,
        summary: ev.summary,
        ...(ev.description
          ? { description: sanitizePlainText(ev.description, 150) }
          : {}),
        ...(ev.location ? { location: ev.location } : {}),
        startLocal: formatLocalTimeOnly(ev.start, timeZone),
        endLocal: formatLocalTimeOnly(ev.end, timeZone),
        aheadOfRunTime,
      };
    });
}

function formatEmailsForPrompt(
  emails: EmailSearchResult[] | null,
  runTimeMs: number,
  timeZone: string,
): FormattedEmailItem[] | null {
  if (!emails) return null;
  return emails
    .filter((em) => !isBirthdayEntry(em.subject, em.snippet))
    .map((em) => {
      const { label, epochMs } = formatLocalDateTimeLabel(em.date, timeZone);
      const aheadOfRunTime =
        epochMs !== null && epochMs > runTimeMs + 5 * 60_000;
      return {
        account: em.account,
        subject: em.subject,
        from: em.from,
        dateLocal: label,
        snippet: sanitizePlainText(em.snippet, 300),
        aheadOfRunTime,
      };
    });
}

async function fetchAccountDigestData(
  env: Env,
  account: GoogleAccount,
  mode: DigestMode,
  todayStr: string,
  tomorrowStr: string,
  timeZone: string,
): Promise<AccountDigestData> {
  const todayBounds = getLocalDayBounds(timeZone, todayStr);
  const tomorrowBounds = getLocalDayBounds(timeZone, tomorrowStr);

  const [todayEventsResult, emailsResult, tomorrowEventsResult] =
    await Promise.allSettled([
      listCalendarEvents(env, {
        account,
        timeMin: todayBounds.timeMin,
        timeMax: todayBounds.timeMax,
      }),
      searchEmails(env, "is:unread newer_than:2d", 10, account),
      mode === "evening"
        ? listCalendarEvents(env, {
          account,
          timeMin: tomorrowBounds.timeMin,
          timeMax: tomorrowBounds.timeMax,
        })
        : Promise.resolve<CalendarEventSummary[]>([]),
    ]);

  return {
    account,
    todayEvents:
      todayEventsResult.status === "fulfilled" ? todayEventsResult.value : null,
    todayEventsError: getSettledError(todayEventsResult),
    tomorrowEvents:
      mode === "evening" && tomorrowEventsResult.status === "fulfilled"
        ? tomorrowEventsResult.value
        : null,
    tomorrowEventsError:
      mode === "evening" ? getSettledError(tomorrowEventsResult) : null,
    emails: emailsResult.status === "fulfilled" ? emailsResult.value : null,
    emailsError: getSettledError(emailsResult),
  };
}

function cleanDigestFormatting(raw: string): string {
  return raw
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/__(.*?)__/g, "$1")
    .replace(/(^|\s)\*([^\s*][^*]*?)\*(?=\s|[.,!?:;]|$)/g, "$1$2")
    .replace(/^[\t ]*[*-]\s+/gm, "• ")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function describeScheduleLoad(
  eventCounts: number[],
  timeframeLabel: string,
): string {
  const total = eventCounts.reduce((sum, count) => sum + count, 0);
  if (total === 0) {
    return `Light ${timeframeLabel} — no non-birthday events scheduled across any account.`;
  }
  if (total <= 2) {
    return `Light ${timeframeLabel} ahead (${total} total event${total === 1 ? "" : "s"}).`;
  }
  if (total <= 5) {
    return `Moderate ${timeframeLabel} ahead (${total} total events).`;
  }
  return `Packed ${timeframeLabel} ahead (${total} total events) — protect focus blocks where possible.`;
}

function buildMorningFallback(
  todayLabel: string,
  accountsData: AccountDigestData[],
  runTimeMs: number,
  timeZone: string,
  runTimeLabel: string,
): string {
  const counts = accountsData.map(
    (d) =>
      (formatEventsForPrompt(d.todayEvents, runTimeMs, timeZone) ?? []).length,
  );
  const blocks: string[] = [
    `**━━━ ☀️ MORNING BRIEFING | ${todayLabel} • ${runTimeLabel} ━━━**`,
    describeScheduleLoad(counts, "day"),
  ];

  for (const data of accountsData) {
    const events = formatEventsForPrompt(data.todayEvents, runTimeMs, timeZone);
    const emails = formatEmailsForPrompt(data.emails, runTimeMs, timeZone);
    const lines: string[] = [`Account: ${data.account}`];

    if (data.todayEventsError) {
      lines.push(`• Schedule error: ${data.todayEventsError}`);
    } else if (!events || events.length === 0) {
      lines.push("• Schedule: No events scheduled today.");
    } else {
      for (const ev of events) {
        const loc = ev.location ? ` @ ${ev.location}` : "";
        const flag = ev.aheadOfRunTime ? " [upcoming]" : "";
        lines.push(`• ${ev.startLocal}–${ev.endLocal}: ${ev.summary}${loc}${flag}`);
      }
    }

    if (data.emailsError) {
      lines.push(`• Emails error: ${data.emailsError}`);
    } else if (!emails || emails.length === 0) {
      lines.push("• Emails (48h): No unread emails.");
    } else {
      for (const em of emails) {
        const flag = em.aheadOfRunTime ? " [timestamp ahead of run time]" : "";
        lines.push(`• Email (${em.dateLocal}${flag}): ${em.subject} — ${em.from}`);
      }
    }

    blocks.push(lines.join("\n"));
  }

  blocks.push(
    [
      "Action Items",
      `1. Review today's scheduled meetings across ${accountLabelList()}.`,
      "2. Triage any unread emails requiring a response.",
    ].join("\n"),
  );

  return blocks.join("\n\n");
}

function buildEveningFallback(
  todayLabel: string,
  accountsData: AccountDigestData[],
  runTimeMs: number,
  timeZone: string,
  runTimeLabel: string,
): string {
  const tomorrowCounts = accountsData.map(
    (d) =>
      (formatEventsForPrompt(d.tomorrowEvents, runTimeMs, timeZone) ?? []).length,
  );
  const blocks: string[] = [
    `**━━━ 🌙 EVENING RECAP | ${todayLabel} • ${runTimeLabel} ━━━**`,
    describeScheduleLoad(tomorrowCounts, "tomorrow"),
  ];

  const wrapUpLines: string[] = ["Today's Wrap-Up"];
  for (const data of accountsData) {
    const events = formatEventsForPrompt(data.todayEvents, runTimeMs, timeZone);
    const emails = formatEmailsForPrompt(data.emails, runTimeMs, timeZone);
    wrapUpLines.push(`• ${data.account}: ${events?.length ?? 0} event(s) today, ${emails?.length ?? 0} unread email(s) to carry over or check.`);
  }
  blocks.push(wrapUpLines.join("\n"));

  const outlookLines: string[] = ["Tomorrow's Outlook"];
  for (const data of accountsData) {
    const tomorrowEvents = formatEventsForPrompt(
      data.tomorrowEvents,
      runTimeMs,
      timeZone,
    );
    if (data.tomorrowEventsError) {
      outlookLines.push(`• ${data.account}: Calendar error (${data.tomorrowEventsError})`);
    } else if (!tomorrowEvents || tomorrowEvents.length === 0) {
      outlookLines.push(`• ${data.account}: No events scheduled tomorrow.`);
    } else {
      for (const ev of tomorrowEvents) {
        const loc = ev.location ? ` @ ${ev.location}` : "";
        outlookLines.push(`• ${data.account} (${ev.startLocal}–${ev.endLocal}): ${ev.summary}${loc}`);
      }
    }
  }
  blocks.push(outlookLines.join("\n"));

  blocks.push(
    [
      "Tonight's Prep",
      `1. Confirm tomorrow's first meeting times and locations across ${accountLabelList()}.`,
      "2. Clear or flag any remaining unread emails before tomorrow morning.",
    ].join("\n"),
  );

  return blocks.join("\n\n");
}

function buildSharedPromptRules(timeZone: string): string[] {
  return [
    "Formatting & Accuracy Rules:",
    "- Do NOT use any raw Markdown asterisks (** or *).",
    "- Use clean plain-text section headers, single-level '• ' bullets, and short numbered lists (1., 2., 3.).",
    "- Separate every paragraph, section header, bullet group, and numbered block with a blank line (\\n\\n) for easy mobile scanning.",
    "- Exclude all birthday events and birthday reminders.",
    "- Keep exact figures (such as full IDR amounts) identical and unrounded across every section, including Action Items and Tonight's Prep.",
    `- Clearly label the ${accountLabelList()} accounts and use explicit ${zoneLabel(timeZone)} timestamps.`,
    "- Flag any email or item marked aheadOfRunTime: true as ahead of the scheduled run time rather than stating it arrived earlier.",
    "- Do not invent any events, emails, or figures not present in ACCOUNTS_DATA.",
  ];
}

function buildMorningPrompt(
  todayLabel: string,
  accountsData: AccountDigestData[],
  runTimeMs: number,
  timeZone: string,
  runTimeLabel: string,
): string {
  const payload = accountsData.map((data) => ({
    account: data.account,
    calendarToday: data.todayEventsError
      ? { error: data.todayEventsError }
      : formatEventsForPrompt(data.todayEvents, runTimeMs, timeZone),
    unreadEmails48h: data.emailsError
      ? { error: data.emailsError }
      : formatEmailsForPrompt(data.emails, runTimeMs, timeZone),
  }));

  return [
    `Prepare a compact Morning Briefing for ${todayLabel} • ${runTimeLabel} covering ${accountLabelList()}.`,
    "",
    "Required Sections (each separated by a blank line):",
    `1) Header ('**━━━ ☀️ MORNING BRIEFING | ${todayLabel} • ${runTimeLabel} ━━━**') + 1-sentence summary of how packed or light today is.`,
    ...accountsData.map(
      (data, index) =>
        `${index + 2}) Account section for '${data.account}' (today's local schedule and unread emails, excluding birthdays).`,
    ),
    `${accountsData.length + 2}) Numbered 'Action Items' list (1., 2., ...).`,
    "",
    ...buildSharedPromptRules(timeZone),
    "",
    "ACCOUNTS_DATA:",
    JSON.stringify(payload),
  ].join("\n");
}

function buildEveningPrompt(
  todayLabel: string,
  tomorrowLabel: string,
  accountsData: AccountDigestData[],
  runTimeMs: number,
  timeZone: string,
  runTimeLabel: string,
): string {
  const payload = accountsData.map((data) => ({
    account: data.account,
    calendarToday: data.todayEventsError
      ? { error: data.todayEventsError }
      : formatEventsForPrompt(data.todayEvents, runTimeMs, timeZone),
    calendarTomorrow: data.tomorrowEventsError
      ? { error: data.tomorrowEventsError }
      : formatEventsForPrompt(data.tomorrowEvents, runTimeMs, timeZone),
    unreadEmails48h: data.emailsError
      ? { error: data.emailsError }
      : formatEmailsForPrompt(data.emails, runTimeMs, timeZone),
  }));

  return [
    `Prepare a compact Evening Recap for ${todayLabel} • ${runTimeLabel} (with tomorrow's outlook for ${tomorrowLabel}) covering ${accountLabelList()}.`,
    "",
    "Required Sections (each separated by a blank line):",
    `1) Header ('**━━━ 🌙 EVENING RECAP | ${todayLabel} • ${runTimeLabel} ━━━**') + 1-sentence summary of today and tomorrow.`,
    `2) 'Today's Wrap-Up': status/items for ${accountLabelList()} today + carryover items to check (excluding birthdays).`,
    `3) 'Tomorrow's Outlook': upcoming meetings/schedule for tomorrow and relevant inbox items for ${accountLabelList()} (excluding birthdays).`,
    "4) Numbered 'Tonight's Prep' checklist (1., 2., ...).",
    "",
    ...buildSharedPromptRules(timeZone),
    "",
    "ACCOUNTS_DATA:",
    JSON.stringify(payload),
  ].join("\n");
}

/**
 * Runs either the Morning Briefing or Evening Recap digest and sends it to Telegram.
 */
export async function runDailyBriefing(
  env: Env,
  targetChatId?: number | string,
  replyToMessageId?: number,
  mode: DigestMode = "morning",
  scheduledTimeMs: number = Date.now(),
): Promise<void> {
  const chatId = targetChatId ?? env.ALLOWED_TELEGRAM_USER_ID?.trim();
  if (!env.TELEGRAM_BOT_TOKEN || !chatId) {
    console.error("[cron] Missing TELEGRAM_BOT_TOKEN or ALLOWED_TELEGRAM_USER_ID.");
    return;
  }

  const timeZone = resolveTimeZone(env);
  const runDate = new Date(scheduledTimeMs);
  const tomorrowDate = new Date(scheduledTimeMs + 24 * 60 * 60 * 1000);
  const todayStr = getLocalDateString(runDate, timeZone);
  const tomorrowStr = getLocalDateString(tomorrowDate, timeZone);
  const todayLabel = formatLocalDateLabel(runDate, timeZone);
  const tomorrowLabel = formatLocalDateLabel(tomorrowDate, timeZone);
  const runTimeLabel = formatLocalClock(scheduledTimeMs, timeZone);

  const accountsData = await Promise.all(
    GOOGLE_ACCOUNTS.map((account) =>
      fetchAccountDigestData(env, account, mode, todayStr, tomorrowStr, timeZone),
    ),
  );

  const prompt =
    mode === "evening"
      ? buildEveningPrompt(
        todayLabel,
        tomorrowLabel,
        accountsData,
        scheduledTimeMs,
        timeZone,
        runTimeLabel,
      )
      : buildMorningPrompt(
        todayLabel,
        accountsData,
        scheduledTimeMs,
        timeZone,
        runTimeLabel,
      );

  let digestText = "";
  try {
    const generated = await generateBriefingText(env, prompt);
    digestText = cleanDigestFormatting(generated);
  } catch (error) {
    console.error(`[cron] LLM ${mode} digest failed; using fallback:`, error);
  }

  if (!digestText) {
    digestText =
      mode === "evening"
        ? buildEveningFallback(
          todayLabel,
          accountsData,
          scheduledTimeMs,
          timeZone,
          runTimeLabel,
        )
        : buildMorningFallback(
          todayLabel,
          accountsData,
          scheduledTimeMs,
          timeZone,
          runTimeLabel,
        );
  }

  await sendSafeTelegramReply(
    env.TELEGRAM_BOT_TOKEN,
    chatId,
    digestText,
    replyToMessageId,
  );

  const weatherDayIndex = mode === "evening" ? 1 : 0;
  try {
    const weatherReport = await getWeatherReportForChat(
      env,
      chatId,
      weatherDayIndex,
    );
    await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `<b>━━━ 🌦️ WEATHER &amp; PREP ━━━</b>\n\n${escapeHtml(weatherReport)}\n\nAre you in this area?`, {
      parseMode: "HTML",
      replyMarkup: {
        inline_keyboard: [
          [
            { text: "Yes, I'm here", callback_data: "weather_loc_ok" },
            { text: "No, update location", callback_data: "weather_loc_change" },
          ],
        ],
      },
    });
  } catch (error) {
    console.error(`[cron] ${mode} weather report failed:`, error);
  }
}

/**
 * Routes Cloudflare Cron Triggers to the Morning Briefing or Evening Recap.
 */
export async function handleScheduledCron(
  event: ScheduledEvent,
  env: Env,
): Promise<void> {
  if (event.cron === CRON_MORNING_BRIEFING) {
    await runDailyBriefing(env, undefined, undefined, "morning", event.scheduledTime);
    return;
  }

  if (event.cron === CRON_EVENING_RECAP) {
    await runDailyBriefing(env, undefined, undefined, "evening", event.scheduledTime);
    return;
  }

  console.warn(
    JSON.stringify({
      level: "warn",
      event: "unrecognized_cron",
      cron: event.cron,
      scheduledTime: event.scheduledTime,
    }),
  );
}
