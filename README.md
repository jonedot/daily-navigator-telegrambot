# Daily Navigator (Telegram + Cloudflare Worker)

A personal Telegram assistant: a morning briefing and evening recap built from
your Google Calendar and Gmail, a location-aware weather & prep report, and a
natural-language chat interface. Runs on Cloudflare Workers (free tier).

## Why Daily Navigator?

Nobody wakes up excited to scroll through 47 unread emails—half of which are newsletters you don't remember subscribing to, and three of which actually require you to be a functioning adult today. Daily Navigator pairs your Gmail and Calendar data with an LLM inside a lightweight Telegram bot to do the morning heavy lifting: turning inbox chaos into a neat digest of actionable emails, today's agenda, things you actually need to do, and whether you'll regret leaving home without an umbrella.

If you're like most people, your digital life is split across at least two Google accounts—one for "real work" and one for "everything else." Instead of app-switching like it's a cardio workout, this bot consolidates them into one calm, predictable delivery. It lives on Telegram because millions of people already use it, and unlike certain other messengers, it actually lets developers build and customize bots without jumping through ten bureaucratic hoops.

Not in the mood to wait for the morning briefing? Just ask the bot directly about a specific email thread or calendar event and let it dig it up for you.

> **Privacy & LLM Trust Note:** Yes, this bot reads your personal and work communications. Please pick the "brain" wisely—use a trustworthy LLM provider with clear privacy and zero-data-retention policies, and don't hand your inbox over to a shady mystery endpoint just because it's free.

## Heads-Up Before You Start

- **Google Cloud setup takes a few minutes.** You'll need to sign up/sign in to [Google Cloud Console](https://developers.google.com/workspace/guides/create-credentials), enable the **Gmail API** and **Google Calendar API**, configure an OAuth consent screen (and add your Google account(s) as test users if you keep it in Testing mode), and create a **Desktop app** OAuth client to get your `Client ID` and `Client Secret` before running `get-token.mjs`.
- **Lock down your Telegram ID.** Use `@BotFather` (see [Telegram's BotFather guide](https://core.telegram.org/bots/tutorial)) to get your bot token, and `@userinfobot` to grab your **numeric** Telegram user ID (not your `@username`). Setting `ALLOWED_TELEGRAM_USER_ID` strictly ensures the bot only talks to you and silently ignores strangers trying to poke at your emails or calendar.
- **Stick to a trustworthy LLM API.** Avoid random free or dodgy third-party LLM marketplaces/resellers when handling your inbox. Using the official **Gemini API via [Google AI Studio](https://aistudio.google.com/apikey)** as your primary model (with OpenRouter as an optional fallback) is far more reliable and keeps your personal data out of questionable hands.

---

## Features
- ☀️ Morning Briefing and 🌙 Evening Recap — calendar + unread mail, per account
- 🌦️ Weather & prep from Open-Meteo, localized to your shared location (GPS or city)
- 💬 Conversational chat (Gemini primary, OpenRouter fallback) with weather/calendar/Gmail tools
- 🔐 Gmail read / draft / archive only — never sends or deletes mail
- 👤 Multi-account: connect one or more Google accounts (see accounts.json)
- 🛡️ Strict single-user gate: ignores everyone except ALLOWED_TELEGRAM_USER_ID

## Prerequisites
- Node.js 20+ and npm
- A Cloudflare account (Workers free tier) — `wrangler` ships as a dev dependency
- A Telegram bot (create via @BotFather) and your numeric user id (via @userinfobot)
- A Google AI Studio (Gemini) API key (primary)
- An OpenRouter API key (fallback)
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
