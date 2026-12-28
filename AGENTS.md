# Project Rules: Daily Navigator (Telegram + Cloudflare Worker)

## Stack & Constraints
- Runtime: Cloudflare Workers (TypeScript) with `wrangler` CLI.
- State/Storage: Cloudflare KV (binding `CHAT_HISTORY`) — free-tier friendly; avoid paid Durable Objects unless required.
- Interface: Telegram Bot API via Webhook (`POST /webhook`) + Telegram Secret Token header verification (`X-Telegram-Bot-Api-Secret-Token`).

## Security (Strict)
1. Drop any incoming Telegram update whose `message.from.id` / `callback_query.from.id` does not match `env.ALLOWED_TELEGRAM_USER_ID`, returning HTTP 200.
2. Never implement auto-send email tools. Gmail actions are read (`list`, `get`, `search`), draft creation (`create_draft`), and archive (`archive_email`) only. No delete/trash or label modification tools. Calendar actions are `list`, `get`, and `create_event` only.

## Timezone
- Configurable via the `TIMEZONE` env var (IANA name, default `Asia/Jakarta`) resolved in `src/time.ts`. All date parsing, briefings, and displayed timestamps use it. Cron schedules are UTC-fixed, so the displayed local clock is computed from the run time + `TIMEZONE` and is never hardcoded.

## LLM Routing
- Primary: Direct Google AI Studio OpenAI-compatible endpoint (`https://generativelanguage.googleapis.com/v1beta/openai/chat/completions`) using `gemini-3.5-flash-lite` and `env.GEMINI_API_KEY`, with a 10-second `AbortSignal.timeout`.
- Fallback: OpenRouter chat completions (`https://openrouter.ai/api/v1/chat/completions`) using a `models` fallback array (`nvidia/nemotron-3.5-lightning:free`, `liquid/lfm-3-1.7b:free`, `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free`) on non-200, empty choice, or timeout.

## Weather
- Open-Meteo forecast + geocoding (`timezone=auto`, location-based).
- Per-chat KV override `active_location:{chatId}` (12 h TTL); GPS reverse-geocoding via Nominatim; `/weather` + inline location buttons; neutral default location.

## Multi-account Google
- Accounts are defined in `accounts.json`; OAuth tokens are minted per account via `get-token.mjs`.

## KV keys (binding `CHAT_HISTORY`)
- `chat:{userId}` — conversation history, TTL 24 h.
- `active_location:{chatId}` — per-chat weather location override, TTL 12 h.
- `awaiting_location:{chatId}` — pending location prompt state, TTL 15 min.
- `google_access_token:{account}` — cached Google OAuth access token, TTL ~1 h.
- `telegram:callback_updates_enabled` — webhook callback marker, TTL 6 h.

## Coding Workflow
- Keep modular files under `src/` (`telegram.ts`, `llm.ts`, `time.ts`, `google-auth.ts`, `gmail.ts`, `calendar.ts`, `cron.ts`, `weather.ts`, `accounts.ts`).
- Never hardcode API keys or refresh tokens; bind all secrets via `wrangler.toml` / `wrangler secret put`.
