import {
  DEFAULT_ACCOUNT_ID,
  getAccountDefinition,
  missingScopes,
  type GoogleAccount,
} from "./accounts";
import type { Env } from "./types";

// Re-export the account registry surface used by the tools and prompts.
export {
  ACCOUNT_IDS as GOOGLE_ACCOUNTS,
  DEFAULT_ACCOUNT_ID as DEFAULT_GOOGLE_ACCOUNT,
  normalizeAccountId as normalizeGoogleAccount,
  type GoogleAccount,
} from "./accounts";

const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_API_TIMEOUT_MS = 10_000;
const TOKEN_EXPIRY_BUFFER_SECONDS = 120;
const MIN_KV_TTL_SECONDS = 60;

interface AccountCredentials {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

interface TokenResponse {
  access_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

function readEnvString(env: Env, key: string): string {
  const value = (env as unknown as Record<string, unknown>)[key];
  return typeof value === "string" ? value : "";
}

/**
 * Resolves OAuth credentials for an account from the shared account registry.
 * Throws a descriptive error when the account's secrets are not configured,
 * so the caller reports "missing secrets" instead of looping on failures.
 */
function getCredentialsForAccount(env: Env, account: string): AccountCredentials {
  const def =
    getAccountDefinition(account) ?? getAccountDefinition(DEFAULT_ACCOUNT_ID);
  if (!def) {
    throw new Error(`Unknown Google account: ${account}`);
  }

  const { clientIdEnv, clientSecretEnv, refreshTokenEnv } = def.credentials;
  const clientId = readEnvString(env, clientIdEnv);
  const clientSecret = readEnvString(env, clientSecretEnv);
  const refreshToken = readEnvString(env, refreshTokenEnv);

  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error(
      `Missing Google OAuth secrets for account "${def.id}" (${clientIdEnv}, ${clientSecretEnv}, ${refreshTokenEnv}).`,
    );
  }

  return { clientId, clientSecret, refreshToken };
}

function getTokenKvKey(account: string): string {
  return `google_access_token:${account}`;
}

/**
 * Returns a valid Google OAuth access token for the given account,
 * reading from env.CHAT_HISTORY KV first and refreshing only on cache miss.
 */
export async function getGoogleAccessToken(
  env: Env,
  account: GoogleAccount = DEFAULT_ACCOUNT_ID,
): Promise<string> {
  const kvKey = getTokenKvKey(account);

  // Try to read from KV cache
  try {
    const cached = await env.CHAT_HISTORY.get(kvKey, "text");
    if (cached) {
      return cached;
    }
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: "kv_cache_read_failed",
        account,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }

  const creds = getCredentialsForAccount(env, account);
  const body = new URLSearchParams({
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    refresh_token: creds.refreshToken,
    grant_type: "refresh_token",
  });

  const response = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    signal: AbortSignal.timeout(GOOGLE_API_TIMEOUT_MS),
  });

  const data = (await response.json()) as TokenResponse;
  if (!response.ok || !data.access_token) {
    throw new Error(
      `Google OAuth token exchange failed for ${account} (${response.status}): ${data.error_description ?? data.error ?? "unknown error"}`,
    );
  }

  // Surface under-granted refresh tokens early: Google returns the granted
  // scopes on refresh, so a token minted with only gmail.readonly would
  // otherwise fail later with an opaque 403 on draft/archive calls.
  if (data.scope) {
    const granted = data.scope.split(/\s+/).filter(Boolean);
    const def = getAccountDefinition(account);
    const required = def ? def.scopes : [];
    const missing = missingScopes(granted, required);
    if (missing.length > 0) {
      console.warn(
        JSON.stringify({
          event: "google_scopes_missing",
          account,
          missing,
          granted,
          hint: `Re-authorize ${account} with: node get-token.mjs ${account}`,
        }),
      );
    }
  }

  const ttlSeconds = Math.max(
    MIN_KV_TTL_SECONDS,
    Math.floor((data.expires_in ?? 3600) - TOKEN_EXPIRY_BUFFER_SECONDS),
  );

  // Try to write to KV cache
  try {
    await env.CHAT_HISTORY.put(kvKey, data.access_token, {
      expirationTtl: ttlSeconds,
    });
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: "kv_cache_write_failed",
        account,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }

  return data.access_token;
}

/**
 * Performs an authenticated JSON request against a Google REST API endpoint for a specific account.
 */
export async function googleApiJson<T>(
  env: Env,
  account: GoogleAccount,
  url: string,
  init: RequestInit = {},
): Promise<T> {
  const accessToken = await getGoogleAccessToken(env, account);
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${accessToken}`);
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const response = await fetch(url, {
    ...init,
    headers,
    signal: AbortSignal.timeout(GOOGLE_API_TIMEOUT_MS),
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    const scopeHint =
      response.status === 401 || response.status === 403
        ? ` Insufficient scopes for ${account} — re-authorize with: node get-token.mjs ${account}`
        : "";
    throw new Error(
      `Google API error (${response.status}) for ${account} (${url}): ${errorText.slice(0, 300)}.${scopeHint}`,
    );
  }

  return (await response.json()) as T;
}
