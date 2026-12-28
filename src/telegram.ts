const TELEGRAM_API_BASE = "https://api.telegram.org";
const TELEGRAM_SAFE_CHUNK_SIZE = 3800;

export type TelegramParseMode = "HTML" | "MarkdownV2";
export type TelegramChatAction = "typing";

export interface InlineKeyboardButton {
  text: string;
  callback_data?: string;
  url?: string;
}

export interface ReplyKeyboardButton {
  text: string;
  request_location?: boolean;
}

export interface InlineKeyboardMarkup {
  inline_keyboard: InlineKeyboardButton[][];
}

export interface ReplyKeyboardMarkup {
  keyboard: ReplyKeyboardButton[][];
  one_time_keyboard?: boolean;
  resize_keyboard?: boolean;
}

export interface RemoveKeyboardMarkup {
  remove_keyboard: true;
}

export type TelegramReplyMarkup =
  | InlineKeyboardMarkup
  | ReplyKeyboardMarkup
  | RemoveKeyboardMarkup;

export interface SendMessageOptions {
  parseMode?: TelegramParseMode;
  replyToMessageId?: number;
  disableWebPagePreview?: boolean;
  replyMarkup?: TelegramReplyMarkup;
}

/**
 * Escapes untrusted text for safe inclusion in Telegram HTML messages.
 */
export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

async function callTelegramApi(
  botToken: string,
  method: string,
  payload: Record<string, unknown>,
): Promise<Response> {
  const url = `${TELEGRAM_API_BASE}/bot${botToken}/${method}`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errorBody = await response.clone().text();
    console.error(`Telegram API ${method} failed (${response.status}): ${errorBody}`);
  }

  return response;
}

function convertMarkdownTables(raw: string): string {
  const lines = raw.split(/\r?\n/);
  const out: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    // Drop markdown table separator rows like |---|---| or | :---: | ---: |
    if (/^\|?[\s:-]+\|[\s|:-]*$/.test(trimmed)) {
      continue;
    }
    // Convert markdown table rows like | Col A | Col B | into "• Col A — Col B"
    if (trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.length > 2) {
      const cells = trimmed
        .slice(1, -1)
        .split("|")
        .map((c) => c.trim())
        .filter(Boolean);
      if (cells.length > 0) {
        out.push(`• ${cells.join(" — ")}`);
      }
      continue;
    }
    out.push(line);
  }

  return out.join("\n");
}

/**
 * Converts residual Markdown (**bold**, *italic*, # headers, -/* bullets, | tables |)
 * into Telegram-safe HTML while escaping &, <, > outside generated tags.
 */
export function markdownToTelegramHtml(raw: string): string {
  const normalized = raw.replace(/\\n/g, "\n");
  const withoutTables = convertMarkdownTables(normalized);
  return escapeHtml(withoutTables)
    .replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>")
    .replace(/(^|[^\w*])\*([^*\n]+)\*(?!\w)/g, "$1<i>$2</i>")
    .replace(/^#{1,6}\s+(.+)$/gm, "<b>$1</b>")
    .replace(/^[\t ]*[*-]\s+/gm, "• ");
}

function stripToCleanPlainText(text: string): string {
  return text
    .replace(/<\/?(b|i|u|s|code|pre|a)[^>]*>/gi, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/[*#]/g, "")
    .trim();
}

/**
 * Sends a text message to a Telegram chat. Defaults to HTML parse mode,
 * with a clean plain-text fallback if Telegram rejects HTML entities.
 */
export async function sendMessage(
  botToken: string,
  chatId: number | string,
  text: string,
  options: SendMessageOptions = {},
): Promise<Response> {
  const parseMode = options.parseMode ?? "HTML";
  const payload: Record<string, unknown> = {
    chat_id: chatId,
    text,
    parse_mode: parseMode,
  };

  if (options.replyToMessageId !== undefined) {
    payload.reply_to_message_id = options.replyToMessageId;
  }

  if (options.disableWebPagePreview !== undefined) {
    payload.disable_web_page_preview = options.disableWebPagePreview;
  }

  if (options.replyMarkup !== undefined) {
    payload.reply_markup = options.replyMarkup;
  }

  const response = await callTelegramApi(botToken, "sendMessage", payload);
  if (!response.ok && response.status === 400 && parseMode === "HTML") {
    const plainPayload: Record<string, unknown> = {
      chat_id: chatId,
      text: stripToCleanPlainText(text),
    };
    if (options.replyToMessageId !== undefined) {
      plainPayload.reply_to_message_id = options.replyToMessageId;
    }
    if (options.disableWebPagePreview !== undefined) {
      plainPayload.disable_web_page_preview = options.disableWebPagePreview;
    }
    if (options.replyMarkup !== undefined) {
      plainPayload.reply_markup = options.replyMarkup;
    }
    return callTelegramApi(botToken, "sendMessage", plainPayload);
  }

  return response;
}

/**
 * Sends a chat action (e.g. "typing") to indicate bot activity.
 */
export async function sendChatAction(
  botToken: string,
  chatId: number | string,
  action: TelegramChatAction = "typing",
): Promise<Response> {
  return callTelegramApi(botToken, "sendChatAction", {
    chat_id: chatId,
    action,
  });
}

/**
 * Acknowledges an inline button tap so Telegram stops showing a loading spinner.
 */
export async function answerCallbackQuery(
  botToken: string,
  callbackQueryId: string,
  text?: string,
): Promise<Response> {
  const payload: Record<string, unknown> = {
    callback_query_id: callbackQueryId,
  };
  if (text !== undefined) {
    payload.text = text;
  }
  return callTelegramApi(botToken, "answerCallbackQuery", payload);
}

/**
 * Edits only the reply_markup of an existing message, used to remove
 * inline buttons after a callback query has been handled.
 */
export async function editMessageReplyMarkup(
  botToken: string,
  chatId: number | string,
  messageId: number,
  replyMarkup?: TelegramReplyMarkup | null,
): Promise<Response> {
  const payload: Record<string, unknown> = {
    chat_id: chatId,
    message_id: messageId,
  };
  if (replyMarkup !== undefined) {
    payload.reply_markup = replyMarkup;
  }
  return callTelegramApi(botToken, "editMessageReplyMarkup", payload);
}

/**
 * Registers the Telegram webhook URL with secret token verification.
 */
export async function setWebhook(
  botToken: string,
  webhookUrl: string,
  secretToken: string,
): Promise<Response> {
  return callTelegramApi(botToken, "setWebhook", {
    url: webhookUrl,
    secret_token: secretToken,
    allowed_updates: ["message", "callback_query"],
  });
}

/**
 * Converts residual Markdown to Telegram HTML and sends in <=3800-char chunks.
 */
export async function sendSafeTelegramReply(
  botToken: string,
  chatId: number | string,
  rawText: string,
  replyToMessageId?: number,
): Promise<void> {
  const chunks: string[] = [];
  for (let i = 0; i < rawText.length; i += TELEGRAM_SAFE_CHUNK_SIZE) {
    chunks.push(rawText.slice(i, i + TELEGRAM_SAFE_CHUNK_SIZE));
  }

  for (let idx = 0; idx < chunks.length; idx += 1) {
    await sendMessage(botToken, chatId, markdownToTelegramHtml(chunks[idx]), {
      parseMode: "HTML",
      replyToMessageId: idx === 0 ? replyToMessageId : undefined,
    });
  }
}
