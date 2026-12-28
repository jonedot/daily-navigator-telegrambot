import { accountIdList } from "./accounts";
import {
  DEFAULT_GOOGLE_ACCOUNT,
  GOOGLE_ACCOUNTS,
  googleApiJson,
  normalizeGoogleAccount,
  type GoogleAccount,
} from "./google-auth";
import type { ToolRegistry } from "./llm";
import { escapeHtml, sendMessage } from "./telegram";
import type { Env } from "./types";

const GMAIL_API_BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
const MAX_THREAD_MESSAGE_CHARS = 2000;
const MAX_SNIPPET_CHARS = 300;

interface GmailHeader {
  name: string;
  value: string;
}

interface GmailMessagePart {
  mimeType?: string;
  body?: { data?: string };
  parts?: GmailMessagePart[];
}

interface GmailMessageResource {
  id: string;
  threadId?: string;
  labelIds?: string[];
  snippet?: string;
  payload?: {
    headers?: GmailHeader[];
    mimeType?: string;
    body?: { data?: string };
    parts?: GmailMessagePart[];
  };
}

interface GmailListResponse {
  messages?: Array<{ id: string; threadId: string }>;
}

interface GmailThreadResponse {
  id: string;
  messages?: GmailMessageResource[];
}

interface GmailDraftResponse {
  id: string;
  message?: { id: string; threadId?: string };
}

export interface EmailSearchResult {
  account: GoogleAccount;
  messageId: string;
  threadId?: string;
  subject: string;
  from: string;
  date: string;
  snippet: string;
}

function getHeader(headers: GmailHeader[] | undefined, name: string): string {
  if (!headers) return "";
  const target = name.toLowerCase();
  return headers.find((h) => h.name.toLowerCase() === target)?.value ?? "";
}

function decodeBase64Url(encoded: string): string {
  const base64 = encoded.replaceAll("-", "+").replaceAll("_", "/");
  const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function encodeBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function stripHtmlTags(rawText: string): string {
  return rawText
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<blockquote[\s\S]*?<\/blockquote>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

/**
 * Strips HTML/CSS tags, collapses whitespace, and caps output length.
 */
export function sanitizePlainText(rawText: string, maxChars?: number): string {
  const cleaned = stripHtmlTags(rawText).replace(/\s+/g, " ").trim();
  if (maxChars === undefined || cleaned.length <= maxChars) {
    return cleaned;
  }
  if (maxChars <= 3) {
    return cleaned.slice(0, maxChars);
  }
  return `${cleaned.slice(0, maxChars - 3).trimEnd()}...`;
}

function stripHtmlAndBoilerplate(rawText: string, isHtml: boolean): string {
  const text = isHtml ? stripHtmlTags(rawText) : rawText;

  // Strip common reply/quote boilerplate lines so thread context stays compact.
  const lines = text.split(/\r?\n/);
  const cleanedLines: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith(">")) continue;
    if (/^On .+ wrote:\s*$/i.test(trimmed)) break;
    if (/^-{2,}\s*Original Message\s*-{2,}$/i.test(trimmed)) break;
    if (/^From:\s.+$/i.test(trimmed) && cleanedLines.length > 0) break;
    cleanedLines.push(trimmed);
  }

  const compact = cleanedLines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (compact.length > MAX_THREAD_MESSAGE_CHARS) {
    return `${compact.slice(0, MAX_THREAD_MESSAGE_CHARS)}\n...[truncated]`;
  }
  return compact;
}

function extractCleanBodyText(payload?: GmailMessageResource["payload"]): string {
  if (!payload) return "";

  const findPart = (
    parts: GmailMessagePart[] | undefined,
    mimeType: string,
  ): string | null => {
    if (!parts) return null;
    for (const part of parts) {
      if (part.mimeType === mimeType && part.body?.data) {
        return decodeBase64Url(part.body.data);
      }
      if (part.parts) {
        const nested = findPart(part.parts, mimeType);
        if (nested) return nested;
      }
    }
    return null;
  };

  if (payload.mimeType === "text/plain" && payload.body?.data) {
    return stripHtmlAndBoilerplate(decodeBase64Url(payload.body.data), false);
  }

  const plain = findPart(payload.parts, "text/plain");
  if (plain) {
    return stripHtmlAndBoilerplate(plain, false);
  }

  const html =
    payload.mimeType === "text/html" && payload.body?.data
      ? decodeBase64Url(payload.body.data)
      : findPart(payload.parts, "text/html");

  if (html) {
    return stripHtmlAndBoilerplate(html, true);
  }

  return "";
}

function clampMaxResults(raw: unknown, fallback = 5): number {
  const parsed = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(10, Math.floor(parsed));
}

/**
 * Searches Gmail messages using Gmail search syntax and returns compact summaries.
 */
export async function searchEmails(
  env: Env,
  query: string,
  maxResults = 5,
  account: GoogleAccount = DEFAULT_GOOGLE_ACCOUNT,
): Promise<EmailSearchResult[]> {
  const params = new URLSearchParams({
    q: query,
    maxResults: String(clampMaxResults(maxResults, 5)),
  });

  const listData = await googleApiJson<GmailListResponse>(
    env,
    account,
    `${GMAIL_API_BASE}/messages?${params.toString()}`,
  );

  const refs = listData.messages ?? [];
  if (refs.length === 0) return [];

  const details = await Promise.all(
    refs.map((ref) =>
      googleApiJson<GmailMessageResource>(
        env,
        account,
        `${GMAIL_API_BASE}/messages/${encodeURIComponent(ref.id)}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`,
      ),
    ),
  );

  return details.map((msg) => ({
    account,
    messageId: msg.id,
    threadId: msg.threadId,
    subject: getHeader(msg.payload?.headers, "Subject") || "(no subject)",
    from: getHeader(msg.payload?.headers, "From"),
    date: getHeader(msg.payload?.headers, "Date"),
    snippet: sanitizePlainText(msg.snippet ?? "", MAX_SNIPPET_CHARS),
  }));
}

async function getEmailThread(
  env: Env,
  threadId: string,
  account: GoogleAccount = DEFAULT_GOOGLE_ACCOUNT,
) {
  const thread = await googleApiJson<GmailThreadResponse>(
    env,
    account,
    `${GMAIL_API_BASE}/threads/${encodeURIComponent(threadId)}?format=full`,
  );

  const messages = (thread.messages ?? []).map((msg) => ({
    messageId: msg.id,
    from: getHeader(msg.payload?.headers, "From"),
    to: getHeader(msg.payload?.headers, "To"),
    date: getHeader(msg.payload?.headers, "Date"),
    subject: getHeader(msg.payload?.headers, "Subject") || "(no subject)",
    body:
      extractCleanBodyText(msg.payload) ||
      sanitizePlainText(msg.snippet ?? "", MAX_SNIPPET_CHARS),
  }));

  return {
    account,
    threadId: thread.id,
    messageCount: messages.length,
    messages,
  };
}

async function createGmailDraft(
  env: Env,
  input: {
    to: string;
    subject: string;
    body: string;
    threadId?: string;
    account?: GoogleAccount;
  },
) {
  const account = input.account ?? DEFAULT_GOOGLE_ACCOUNT;
  const rfc2822Lines = [
    `To: ${input.to}`,
    `Subject: ${input.subject}`,
    'Content-Type: text/plain; charset="UTF-8"',
    "MIME-Version: 1.0",
    "",
    input.body,
  ];
  const raw = encodeBase64Url(rfc2822Lines.join("\r\n"));

  const payload: Record<string, unknown> = {
    message: {
      raw,
      ...(input.threadId ? { threadId: input.threadId } : {}),
    },
  };

  const draft = await googleApiJson<GmailDraftResponse>(
    env,
    account,
    `${GMAIL_API_BASE}/drafts`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );

  return {
    account,
    draftId: draft.id,
    messageId: draft.message?.id,
    threadId: draft.message?.threadId,
    status: "draft_created",
  };
}

async function modifyEmailLabels(
  env: Env,
  messageId: string,
  addLabelIds: string[] = [],
  removeLabelIds: string[] = [],
  account: GoogleAccount = DEFAULT_GOOGLE_ACCOUNT,
) {
  const result = await googleApiJson<GmailMessageResource>(
    env,
    account,
    `${GMAIL_API_BASE}/messages/${encodeURIComponent(messageId)}/modify`,
    {
      method: "POST",
      body: JSON.stringify({
        addLabelIds,
        removeLabelIds,
      }),
    },
  );

  return {
    account,
    messageId: result.id,
    threadId: result.threadId,
    labelIds: result.labelIds ?? [],
    status: "success",
  };
}

/**
 * Archives a Gmail message by removing the INBOX label. Exported so the
 * Telegram confirmation handler can execute a user-approved archive.
 */
export async function archiveEmail(
  env: Env,
  messageId: string,
  account: GoogleAccount = DEFAULT_GOOGLE_ACCOUNT,
) {
  // Archiving in Gmail means removing the INBOX label
  return modifyEmailLabels(env, messageId, [], ["INBOX"], account);
}

const PENDING_ARCHIVE_TTL_SECONDS = 10 * 60;

export interface PendingArchive {
  account: GoogleAccount;
  messageIds: string[];
}

export function getPendingArchiveKey(chatId: number | string): string {
  return `pending_archive:${chatId}`;
}

/**
 * Reads a pending archive request awaiting Telegram confirmation for a chat.
 */
export async function getPendingArchive(
  env: Env,
  chatId: number | string,
): Promise<PendingArchive | null> {
  try {
    const stored = await env.CHAT_HISTORY.get<PendingArchive>(
      getPendingArchiveKey(chatId),
      "json",
    );
    if (
      stored &&
      typeof stored.account === "string" &&
      Array.isArray(stored.messageIds)
    ) {
      return {
        account: stored.account,
        messageIds: stored.messageIds.filter(
          (id): id is string => typeof id === "string",
        ),
      };
    }
  } catch (error) {
    console.warn("Failed to read pending archive from KV:", error);
  }
  return null;
}

export async function setPendingArchive(
  env: Env,
  chatId: number | string,
  pending: PendingArchive,
): Promise<void> {
  await env.CHAT_HISTORY.put(
    getPendingArchiveKey(chatId),
    JSON.stringify(pending),
    { expirationTtl: PENDING_ARCHIVE_TTL_SECONDS },
  );
}

export async function clearPendingArchive(
  env: Env,
  chatId: number | string,
): Promise<void> {
  await env.CHAT_HISTORY.delete(getPendingArchiveKey(chatId));
}

const MAX_PENDING_ARCHIVE_IDS = 25;

function collectArchiveIds(args: Record<string, unknown>): string[] {
  const ids: string[] = [];
  if (typeof args.messageId === "string" && args.messageId.trim()) {
    ids.push(args.messageId.trim());
  }
  if (Array.isArray(args.messageIds)) {
    for (const raw of args.messageIds) {
      if (typeof raw === "string" && raw.trim()) ids.push(raw.trim());
    }
  }
  return [...new Set(ids)].slice(0, MAX_PENDING_ARCHIVE_IDS);
}

const accountSchemaProperty = {
  type: "string",
  enum: [...GOOGLE_ACCOUNTS],
  description: `Which Google account to use (${accountIdList()}). Defaults to '${DEFAULT_GOOGLE_ACCOUNT}'.`,
};

export const gmailTools: ToolRegistry = {
  search_emails: {
    definition: {
      type: "function",
      function: {
        name: "search_emails",
        description:
          "Search Gmail messages using Gmail search syntax (e.g. 'is:unread', 'from:recruiter', 'newer_than:2d'). Returns message IDs, thread IDs, subjects, senders, dates, and snippets.",
        parameters: {
          type: "object",
          properties: {
            account: accountSchemaProperty,
            query: {
              type: "string",
              description: "Gmail search query string.",
            },
            maxResults: {
              type: "number",
              description: "Maximum number of results to return (default 5, max 10).",
            },
          },
          required: ["query"],
        },
      },
    },
    execute: async (args, env) => {
      const query = String(args.query ?? "").trim();
      if (!query) {
        return JSON.stringify({ error: "query is required" });
      }
      const account = normalizeGoogleAccount(args.account);
      const results = await searchEmails(
        env,
        query,
        clampMaxResults(args.maxResults, 5),
        account,
      );
      return JSON.stringify(results);
    },
  },

  get_email_thread: {
    definition: {
      type: "function",
      function: {
        name: "get_email_thread",
        description:
          "Fetch a full Gmail thread by threadId and extract clean plain-text message bodies.",
        parameters: {
          type: "object",
          properties: {
            account: accountSchemaProperty,
            threadId: {
              type: "string",
              description: "The Gmail thread ID.",
            },
          },
          required: ["threadId"],
        },
      },
    },
    execute: async (args, env) => {
      const threadId = String(args.threadId ?? "").trim();
      if (!threadId) {
        return JSON.stringify({ error: "threadId is required" });
      }
      const account = normalizeGoogleAccount(args.account);
      const thread = await getEmailThread(env, threadId, account);
      return JSON.stringify(thread);
    },
  },

  create_gmail_draft: {
    definition: {
      type: "function",
      function: {
        name: "create_gmail_draft",
        description:
          "Create a Gmail draft email (strictly draft-only, never auto-sends).",
        parameters: {
          type: "object",
          properties: {
            account: accountSchemaProperty,
            to: {
              type: "string",
              description: "Recipient email address.",
            },
            subject: {
              type: "string",
              description: "Email subject line.",
            },
            body: {
              type: "string",
              description: "Plain-text email body.",
            },
            threadId: {
              type: "string",
              description: "Optional Gmail threadId if drafting a reply.",
            },
          },
          required: ["to", "subject", "body"],
        },
      },
    },
    execute: async (args, env) => {
      const to = String(args.to ?? "").trim();
      const subject = String(args.subject ?? "").trim();
      const body = String(args.body ?? "");
      const threadId =
        typeof args.threadId === "string" && args.threadId.trim()
          ? args.threadId.trim()
          : undefined;

      if (!to || !subject || !body) {
        return JSON.stringify({ error: "to, subject, and body are required" });
      }

      const account = normalizeGoogleAccount(args.account);
      const draft = await createGmailDraft(env, {
        to,
        subject,
        body,
        threadId,
        account,
      });
      return JSON.stringify(draft);
    },
  },

  archive_email: {
    definition: {
      type: "function",
      function: {
        name: "archive_email",
        description:
          "Queue archiving one or more Gmail messages (removes the INBOX label). This does NOT archive immediately: the user is asked to confirm with a Telegram button, and archiving runs only after they tap it.",
        parameters: {
          type: "object",
          properties: {
            account: accountSchemaProperty,
            messageId: {
              type: "string",
              description: "A single Gmail message ID to archive.",
            },
            messageIds: {
              type: "array",
              items: { type: "string" },
              description:
                "Multiple Gmail message IDs to archive in one confirmed batch.",
            },
          },
          required: [],
        },
      },
    },
    execute: async (args, env, context) => {
      const account = normalizeGoogleAccount(args.account);
      const ids = collectArchiveIds(args);
      if (ids.length === 0) {
        return JSON.stringify({
          error: "Provide messageId or messageIds to archive.",
        });
      }
      const chatId = context?.chatId;
      if (chatId === undefined) {
        return JSON.stringify({
          error: "No chat context available to confirm the archive.",
        });
      }

      const existing = await getPendingArchive(env, chatId);
      const merged = [
        ...new Set([...(existing?.messageIds ?? []), ...ids]),
      ].slice(0, MAX_PENDING_ARCHIVE_IDS);
      await setPendingArchive(env, chatId, { account, messageIds: merged });

      const count = merged.length;
      await sendMessage(
        env.TELEGRAM_BOT_TOKEN,
        chatId,
        escapeHtml(
          `Archive ${count} message${count === 1 ? "" : "s"} from '${account}'?`,
        ),
        {
          parseMode: "HTML",
          replyMarkup: {
            inline_keyboard: [
              [
                { text: "Archive", callback_data: "archive_confirm" },
                { text: "Cancel", callback_data: "archive_cancel" },
              ],
            ],
          },
        },
      );

      return JSON.stringify({
        status: "awaiting_confirmation",
        account,
        count,
        messageIds: merged,
        note: "Archive queued. It runs only after the user taps the confirmation button.",
      });
    },
  },
};
