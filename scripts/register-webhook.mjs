import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

/**
 * Registers the Telegram webhook URL with secret token verification.
 *
 * Usage:
 *   TELEGRAM_BOT_TOKEN=... TELEGRAM_WEBHOOK_SECRET=... WORKER_URL=https://your-worker.workers.dev npm run register-webhook
 *   (or set those values in the repo-root .dev.vars and run: npm run register-webhook -- https://your-worker.workers.dev)
 */

// Minimal .dev.vars / .env loader (no dotenv dependency).
// This script lives in scripts/, so resolve the repo root one level up.
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
for (const name of [".dev.vars", ".env"]) {
  const file = path.join(rootDir, name);
  if (!existsSync(file)) continue;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match) continue;
    const [, key, rawValue] = match;
    if (process.env[key] !== undefined) continue;
    process.env[key] = rawValue.replace(/^["']|["']$/g, "");
  }
}

const botToken = process.env.TELEGRAM_BOT_TOKEN;
const webhookSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
const workerUrl = process.env.WORKER_URL ?? process.argv[2];

if (!botToken || !webhookSecret || !workerUrl) {
  console.error(
    "Missing required inputs. Provide TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET, and WORKER_URL (or pass URL as arg).",
  );
  process.exit(1);
}

const normalizedBase = workerUrl.replace(/\/+$/, "");
const webhookUrl = normalizedBase.endsWith("/webhook")
  ? normalizedBase
  : `${normalizedBase}/webhook`;

const response = await fetch(`https://api.telegram.org/bot${botToken}/setWebhook`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    url: webhookUrl,
    secret_token: webhookSecret,
    allowed_updates: ["message", "callback_query"],
  }),
});

const body = await response.text();
if (!response.ok) {
  console.error(`Failed to register webhook (${response.status}): ${body}`);
  process.exit(1);
}

console.log(`Webhook registered to ${webhookUrl}`);
console.log(body);
