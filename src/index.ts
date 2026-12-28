import { handleScheduledCron, runDailyBriefing } from "./cron";
import { archiveEmail, clearPendingArchive, getPendingArchive } from "./gmail";
import { clearChatHistory, runChatTurn } from "./llm";
import {
  answerCallbackQuery,
  editMessageReplyMarkup,
  escapeHtml,
  sendChatAction,
  sendMessage,
  sendSafeTelegramReply,
  setWebhook,
} from "./telegram";
import { resolveTimeZone, zoneLabel } from "./time";
import type { Env, TelegramCallbackQuery, TelegramUpdate } from "./types";
import {
  clearAwaitingLocation,
  getActiveLocation,
  getWeatherReport,
  isAwaitingLocation,
  resolveLocationFromPlaceName,
  resolveLocationFromCoordinates,
  saveActiveLocation,
  setAwaitingLocation,
  type ActiveLocation,
} from "./weather";

/**
 * Formats a Date into a readable timestamp in the configured timezone.
 */
function formatLocalTime(timeZone: string, date: Date = new Date()): string {
  const formatted = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(date);

  return `${formatted} ${zoneLabel(timeZone, date)}`;
}

/**
 * Constant-time string comparison to avoid timing leaks on webhook secret checks.
 */
function timingSafeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);

  if (aBytes.length !== bBytes.length) {
    return false;
  }

  let diff = 0;
  for (let i = 0; i < aBytes.length; i += 1) {
    diff |= aBytes[i] ^ bBytes[i];
  }
  return diff === 0;
}

function isAuthorizedSecret(request: Request, env: Env): boolean {
  const expected = env.TELEGRAM_WEBHOOK_SECRET;
  const provided = request.headers.get("X-Telegram-Bot-Api-Secret-Token");

  if (!expected || !provided) {
    return false;
  }

  return timingSafeEqual(provided, expected);
}

const CALLBACK_WEBHOOK_MARKER_KEY = "telegram:callback_updates_enabled";
const CALLBACK_WEBHOOK_MARKER_TTL_SECONDS = 6 * 60 * 60;

async function ensureCallbackUpdatesEnabled(
  request: Request,
  env: Env,
): Promise<void> {
  try {
    const configured = await env.CHAT_HISTORY.get(
      CALLBACK_WEBHOOK_MARKER_KEY,
      "text",
    );
    if (configured === "1") {
      return;
    }

    const webhookUrl = `${new URL(request.url).origin}/webhook`;
    const response = await setWebhook(
      env.TELEGRAM_BOT_TOKEN,
      webhookUrl,
      env.TELEGRAM_WEBHOOK_SECRET,
    );
    if (!response.ok) {
      console.error(
        "Failed to enable Telegram callback updates:",
        await response.clone().text().catch(() => ""),
      );
      return;
    }

    await env.CHAT_HISTORY.put(CALLBACK_WEBHOOK_MARKER_KEY, "1", {
      expirationTtl: CALLBACK_WEBHOOK_MARKER_TTL_SECONDS,
    });
    console.info("Telegram webhook configured for message and callback_query updates.");
  } catch (error) {
    console.error("Could not ensure Telegram callback updates are enabled:", error);
  }
}

function isAllowedUser(update: TelegramUpdate, env: Env): boolean {
  const messageUserId = update.message?.from?.id;
  const callbackUserId = update.callback_query?.from?.id;
  const userId = messageUserId ?? callbackUserId;
  const chatType =
    update.message?.chat?.type ?? update.callback_query?.message?.chat?.type;
  if (userId === undefined || !env.ALLOWED_TELEGRAM_USER_ID) {
    return false;
  }

  if (chatType !== "private") {
    return false;
  }

  return String(userId) === env.ALLOWED_TELEGRAM_USER_ID.trim();
}

function buildWeatherLocationKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: "Yes, I'm here", callback_data: "weather_loc_ok" },
        { text: "No, update location", callback_data: "weather_loc_change" },
      ],
    ],
  };
}

async function sendWeatherReport(
  chatId: number,
  env: Env,
  dayIndex: 0 | 1 = 0,
  locationOverride?: ActiveLocation,
  replyToMessageId?: number,
): Promise<void> {
  const location = locationOverride ?? (await getActiveLocation(env, chatId));
  const report = await getWeatherReport(location, dayIndex);
  await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, escapeHtml(report), {
    parseMode: "HTML",
    replyToMessageId,
    replyMarkup: buildWeatherLocationKeyboard(),
  });
}

async function handleWeatherCommand(
  chatId: number,
  messageId: number,
  env: Env,
): Promise<void> {
  await sendChatAction(env.TELEGRAM_BOT_TOKEN, chatId, "typing");
  try {
    await sendWeatherReport(chatId, env, 0, undefined, messageId);
  } catch (error) {
    console.error("Weather command failed:", error);
    await sendMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      "Sorry, I couldn't fetch the weather right now. Please try again in a moment.",
      { parseMode: "HTML", replyToMessageId: messageId },
    );
  }
}

async function handleLocationSelected(
  chatId: number,
  env: Env,
  location: ActiveLocation,
): Promise<void> {
  await saveActiveLocation(env, chatId, location);
  await clearAwaitingLocation(env, chatId);
  await sendChatAction(env.TELEGRAM_BOT_TOKEN, chatId, "typing");
  try {
    await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, escapeHtml(`Location updated to ${location.name}.`), {
      parseMode: "HTML",
      replyMarkup: { remove_keyboard: true },
    });
    await sendWeatherReport(chatId, env, 0, location);
  } catch (error) {
    console.error("Updated weather report failed:", error);
    await sendMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      "Location saved, but I couldn't fetch the weather right now. Please try /weather again in a moment.",
      { parseMode: "HTML", replyMarkup: { remove_keyboard: true } },
    );
  }
}

async function handleCallbackQuery(
  callbackQuery: TelegramCallbackQuery,
  env: Env,
): Promise<void> {
  const chatId = callbackQuery.message?.chat?.id;
  const messageId = callbackQuery.message?.message_id;

  console.info(
    JSON.stringify({
      event: "telegram_callback_received",
      callbackId: callbackQuery.id,
      action: callbackQuery.data ?? "missing",
      chatId: chatId ?? null,
      messageId: messageId ?? null,
    }),
  );

  if (chatId === undefined) {
    await answerCallbackQuery(
      env.TELEGRAM_BOT_TOKEN,
      callbackQuery.id,
      "I couldn't identify this chat. Please send /weather again.",
    );
    return;
  }

  if (callbackQuery.data === "weather_loc_ok") {
    const answer = await answerCallbackQuery(
      env.TELEGRAM_BOT_TOKEN,
      callbackQuery.id,
      "Got it — I'll use this area for now.",
    );
    if (!answer.ok) {
      console.error("Telegram callback acknowledgement failed:", await answer.text());
    }
    if (messageId !== undefined) {
      const edit = await editMessageReplyMarkup(
        env.TELEGRAM_BOT_TOKEN,
        chatId,
        messageId,
        { inline_keyboard: [] },
      );
      if (!edit.ok) {
        console.error("Telegram keyboard removal failed:", await edit.text());
      }
    }
    return;
  }

  if (callbackQuery.data === "weather_loc_change") {
    const answer = await answerCallbackQuery(
      env.TELEGRAM_BOT_TOKEN,
      callbackQuery.id,
      "Sure — send me your location or a place name.",
    );
    if (!answer.ok) {
      console.error("Telegram callback acknowledgement failed:", await answer.text());
    }

    await setAwaitingLocation(env, chatId);
    const prompt = await sendMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      "Where should I check the weather? Share your GPS location below, or type an area or city name.",
      {
        parseMode: "HTML",
        replyMarkup: {
          keyboard: [[{ text: "Share my location", request_location: true }]],
          one_time_keyboard: true,
          resize_keyboard: true,
        },
      },
    );
    if (!prompt.ok) {
      console.error("Telegram location prompt failed:", await prompt.text());
    }
    return;
  }

  if (callbackQuery.data === "archive_confirm") {
    const answer = await answerCallbackQuery(
      env.TELEGRAM_BOT_TOKEN,
      callbackQuery.id,
      "Archiving…",
    );
    if (!answer.ok) {
      console.error("Telegram callback acknowledgement failed:", await answer.text());
    }

    const pending = await getPendingArchive(env, chatId);
    if (!pending || pending.messageIds.length === 0) {
      await sendMessage(
        env.TELEGRAM_BOT_TOKEN,
        chatId,
        "Nothing to archive — the request may have expired. Please ask again.",
        { parseMode: "HTML" },
      );
      return;
    }

    let succeeded = 0;
    let failed = 0;
    for (const messageId of pending.messageIds) {
      try {
        await archiveEmail(env, messageId, pending.account);
        succeeded += 1;
      } catch (error) {
        failed += 1;
        console.error(`archive_email failed for ${messageId}:`, error);
      }
    }
    await clearPendingArchive(env, chatId);

    if (messageId !== undefined) {
      await editMessageReplyMarkup(env.TELEGRAM_BOT_TOKEN, chatId, messageId, {
        inline_keyboard: [],
      });
    }

    const summary =
      failed === 0
        ? `Archived ${succeeded} message${succeeded === 1 ? "" : "s"} from '${pending.account}'.`
        : `Archived ${succeeded}, failed ${failed} from '${pending.account}'.`;
    await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, escapeHtml(summary), {
      parseMode: "HTML",
    });
    return;
  }

  if (callbackQuery.data === "archive_cancel") {
    const answer = await answerCallbackQuery(
      env.TELEGRAM_BOT_TOKEN,
      callbackQuery.id,
      "Archive cancelled.",
    );
    if (!answer.ok) {
      console.error("Telegram callback acknowledgement failed:", await answer.text());
    }
    await clearPendingArchive(env, chatId);
    if (messageId !== undefined) {
      await editMessageReplyMarkup(env.TELEGRAM_BOT_TOKEN, chatId, messageId, {
        inline_keyboard: [],
      });
    }
    await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, "Archive cancelled.", {
      parseMode: "HTML",
    });
    return;
  }

  const answer = await answerCallbackQuery(
    env.TELEGRAM_BOT_TOKEN,
    callbackQuery.id,
    "This weather button is no longer active. Send /weather for a fresh report.",
  );
  if (!answer.ok) {
    console.error("Telegram callback acknowledgement failed:", await answer.text());
  }
}

async function handleAwaitingLocationText(
  chatId: number,
  messageId: number,
  text: string,
  env: Env,
): Promise<boolean> {
  if (!(await isAwaitingLocation(env, chatId))) {
    return false;
  }

  const resolved = await resolveLocationFromPlaceName(text);
  if (!resolved) {
    await sendMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      "I couldn't find that place. Please type another area or city name, or share your GPS location.",
      { parseMode: "HTML", replyToMessageId: messageId },
    );
    return true;
  }

  await handleLocationSelected(chatId, env, resolved);
  return true;
}

async function handlePingCommand(
  chatId: number,
  messageId: number,
  env: Env,
): Promise<void> {
  await sendChatAction(env.TELEGRAM_BOT_TOKEN, chatId, "typing");

  const nowLocal = formatLocalTime(resolveTimeZone(env), new Date());
  const replyText = [
    "<b>Pong!</b>",
    `<b>Status:</b> <code>OK</code>`,
    `<b>Time:</b> <code>${escapeHtml(nowLocal)}</code>`,
  ].join("\n");

  await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, replyText, {
    parseMode: "HTML",
    replyToMessageId: messageId,
  });
}

async function handleClearCommand(
  userId: number,
  chatId: number,
  messageId: number,
  env: Env,
): Promise<void> {
  await clearChatHistory(env, userId);
  await sendMessage(
    env.TELEGRAM_BOT_TOKEN,
    chatId,
    "Conversation memory cleared.",
    {
      parseMode: "HTML",
      replyToMessageId: messageId,
    },
  );
}

async function handleChatMessage(
  userId: number,
  chatId: number,
  messageId: number,
  text: string,
  env: Env,
): Promise<void> {
  await sendChatAction(env.TELEGRAM_BOT_TOKEN, chatId, "typing");

  try {
    const reply = await runChatTurn(env, userId, text, chatId);
    await sendSafeTelegramReply(env.TELEGRAM_BOT_TOKEN, chatId, reply, messageId);
  } catch (error) {
    console.error("LLM chat turn failed:", error);
    await sendMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      "Sorry, I couldn't process that right now. Please try again in a moment.",
      {
        parseMode: "HTML",
        replyToMessageId: messageId,
      },
    );
  }
}

async function handleWebhook(request: Request, env: Env): Promise<Response> {
  if (!isAuthorizedSecret(request, env)) {
    return new Response("Unauthorized", { status: 401 });
  }

  let update: TelegramUpdate;
  try {
    update = (await request.json()) as TelegramUpdate;
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }

  // Strictly drop unauthorized updates with HTTP 200.
  if (!isAllowedUser(update, env)) {
    console.warn(
      JSON.stringify({
        event: "unauthorized_request",
        updateId: update.update_id,
        userId:
          update.message?.from?.id ?? update.callback_query?.from?.id ?? null,
        chatId:
          update.message?.chat?.id ??
          update.callback_query?.message?.chat?.id ??
          null,
        hasMessage: !!update.message,
        hasCallbackQuery: !!update.callback_query,
      }),
    );
    return new Response("OK", { status: 200 });
  }

  await ensureCallbackUpdatesEnabled(request, env);

  if (update.callback_query) {
    await handleCallbackQuery(update.callback_query, env);
    return new Response("OK", { status: 200 });
  }

  const message = update.message;
  const userId = message?.from?.id;

  if (message?.location && userId !== undefined) {
    const location = await resolveLocationFromCoordinates(
      message.location.latitude,
      message.location.longitude,
    );
    await handleLocationSelected(
      message.chat.id,
      env,
      location,
    );
    return new Response("OK", { status: 200 });
  }

  if (!message?.text || userId === undefined) {
    return new Response("OK", { status: 200 });
  }

  const command = message.text.trim().split(/\s+/)[0].toLowerCase();

  if (
    command !== "/weather" &&
    command !== "/ping" &&
    command !== "/clear" &&
    command !== "/briefing" &&
    command !== "/recap" &&
    !command.startsWith("/weather@") &&
    !command.startsWith("/ping@") &&
    !command.startsWith("/clear@") &&
    !command.startsWith("/briefing@") &&
    !command.startsWith("/recap@") &&
    (await handleAwaitingLocationText(
      message.chat.id,
      message.message_id,
      message.text,
      env,
    ))
  ) {
    return new Response("OK", { status: 200 });
  }

  if (command === "/weather" || command.startsWith("/weather@")) {
    await handleWeatherCommand(message.chat.id, message.message_id, env);
  } else if (command === "/ping" || command.startsWith("/ping@")) {
    await handlePingCommand(message.chat.id, message.message_id, env);
  } else if (command === "/clear" || command.startsWith("/clear@")) {
    await handleClearCommand(userId, message.chat.id, message.message_id, env);
  } else if (command === "/briefing" || command.startsWith("/briefing@")) {
    await sendChatAction(env.TELEGRAM_BOT_TOKEN, message.chat.id, "typing");
    await runDailyBriefing(env, message.chat.id, message.message_id, "morning");
  } else if (command === "/recap" || command.startsWith("/recap@")) {
    await sendChatAction(env.TELEGRAM_BOT_TOKEN, message.chat.id, "typing");
    await runDailyBriefing(env, message.chat.id, message.message_id, "evening");
  } else {
    await handleChatMessage(
      userId,
      message.chat.id,
      message.message_id,
      message.text,
      env,
    );
  }

  return new Response("OK", { status: 200 });
}

async function handleRegisterWebhook(request: Request, env: Env): Promise<Response> {
  if (!isAuthorizedSecret(request, env)) {
    return new Response("Unauthorized", { status: 401 });
  }

  if (!env.TELEGRAM_BOT_TOKEN) {
    return new Response("Missing TELEGRAM_BOT_TOKEN", { status: 500 });
  }

  let customUrl: string | undefined;
  try {
    const body = (await request.json()) as { url?: string };
    customUrl = body?.url;
  } catch {
    // Empty or non-JSON body is fine; fall back to the request origin.
  }

  const origin = new URL(request.url).origin;
  let webhookUrl = `${origin}/webhook`;
  if (customUrl) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(customUrl);
    } catch {
      return new Response("Invalid webhook URL", { status: 400 });
    }
    if (parsedUrl.protocol !== "https:") {
      return new Response("Webhook URL must use HTTPS", { status: 400 });
    }
    // Only allow same-origin registration; prevents a leaked secret from
    // repointing the webhook to an attacker-controlled host.
    if (parsedUrl.origin !== origin) {
      return new Response("Webhook URL must match this Worker's origin", {
        status: 400,
      });
    }
    webhookUrl = parsedUrl.toString();
  }
  const telegramRes = await setWebhook(
    env.TELEGRAM_BOT_TOKEN,
    webhookUrl,
    env.TELEGRAM_WEBHOOK_SECRET,
  );

  const responseText = await telegramRes.text();
  return new Response(responseText, {
    status: telegramRes.status,
    headers: { "Content-Type": "application/json" },
  });
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({ status: "ok" });
    }

    if (request.method === "POST" && url.pathname === "/webhook") {
      return handleWebhook(request, env);
    }

    if (request.method === "POST" && url.pathname === "/register-webhook") {
      return handleRegisterWebhook(request, env);
    }

    return new Response("Not Found", { status: 404 });
  },

  async scheduled(
    event: ScheduledEvent,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    const nowLocal = formatLocalTime(resolveTimeZone(env), new Date(event.scheduledTime));
    console.log(`[cron] Scheduled trigger "${event.cron}" executed at ${nowLocal}`);
    ctx.waitUntil(handleScheduledCron(event, env));
  },
};
