# Daily Navigator (Telegram + Cloudflare Worker)

A personal Telegram assistant: a morning briefing and evening recap built from
your Google Calendar and Gmail, a location-aware weather & prep report, and a
natural-language chat interface. Runs on Cloudflare Workers (free tier).

## Features
- ☀️ Morning Briefing and 🌙 Evening Recap — calendar + unread mail, per account
- 🌦️ Weather & prep from Open-Meteo, localized to your shared location (GPS or city)
- 💬 Conversational chat (OpenRouter primary, Gemini fallback) with weather/calendar/Gmail tools
- 🔐 Gmail read / draft / archive only — never sends or deletes mail
- 👤 Multi-account: connect one or more Google accounts (see accounts.json)
- 🛡️ Strict single-user gate: ignores everyone except ALLOWED_TELEGRAM_USER_ID

## Prerequisites
- Node.js 20+ and npm
- A Cloudflare account (Workers free tier) — `wrangler` ships as a dev dependency
- A Telegram bot (create via @BotFather) and your numeric user id (via @userinfobot)
- An OpenRouter API key
- A Google AI Studio (Gemini) API key
- A Google Cloud project with an OAuth client (Desktop app); Gmail API + Calendar API enabled
- Your IANA timezone (e.g. Asia/Jakarta)

## Setup
1. `npm install`
2. `cp .dev.vars.example .dev.vars` and fill in every value.
3. Create a KV namespace and paste its id into `wrangler.toml`:
   `npx wrangler kv namespace create CHAT_HISTORY`
4. Edit `accounts.json`: set `email` and (optionally) add more accounts.
5. Mint a Google refresh token per account: `node get-token.mjs personal`.
6. Provision production secrets: `npx wrangler secret put <NAME>` for each secret.
7. `npm run dev` to test locally.
8. `npm run deploy`
9. Register the webhook: `npm run register-webhook -- https://<your-worker>.workers.dev`
10. In Telegram: `/ping`, then `/weather`, then `/briefing`.

## Commands
`/ping` · `/weather` · `/briefing` · `/recap` · `/clear` · free-text chat otherwise

## Notes
- Briefings fire at 00:00 and 13:00 UTC (see wrangler.toml crons); the local clock time depends on your TIMEZONE.
- Only ALLOWED_TELEGRAM_USER_ID is served; all other senders are dropped with HTTP 200.
- Secrets live only in `.dev.vars` (local) / `wrangler secret` (prod); never commit them.
