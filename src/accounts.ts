import rawConfig from "../accounts.json";
import type { Env } from "./types";

/**
 * Per-account capability flags. Each account owns its own set; the OAuth
 * scopes required for an account are derived from these.
 */
export interface AccountCapabilities {
  gmailRead: boolean;
  gmailDraft: boolean;
  gmailArchive: boolean;
  calendarRead: boolean;
  calendarCreate: boolean;
}

type CapabilityKey = keyof AccountCapabilities;

/** Env var names that hold an account's OAuth credentials (values come from secrets). */
export interface AccountCredentialRefs {
  clientIdEnv: string;
  clientSecretEnv: string;
  refreshTokenEnv: string;
}

/** One self-contained account block: identity, secrets, scopes, and capabilities. */
export interface AccountDefinition {
  id: string;
  displayName: string;
  email: string;
  isDefault: boolean;
  credentials: AccountCredentialRefs;
  capabilities: AccountCapabilities;
  /** OAuth scopes required by the enabled capabilities. */
  scopes: string[];
}

export type GoogleAccount = string;

interface RawAccount {
  id: string;
  displayName: string;
  email: string;
  isDefault?: boolean;
  credentials: AccountCredentialRefs;
  capabilities: string[];
}

interface RawConfig {
  defaultAccountId: string;
  scopes: Record<string, string>;
  accounts: RawAccount[];
}

const config = rawConfig as unknown as RawConfig;

const SCOPE_URLS: Record<string, string> = { ...config.scopes };

// Full-access grant scopes, treated as supersets when checking grants.
const GMAIL_FULL_SCOPE = "https://mail.google.com/";
const CALENDAR_FULL_SCOPE = "https://www.googleapis.com/auth/calendar";

const CAPABILITY_KEYS: CapabilityKey[] = [
  "gmailRead",
  "gmailDraft",
  "gmailArchive",
  "calendarRead",
  "calendarCreate",
];

function buildCapabilities(list: string[]): AccountCapabilities {
  const set = new Set(list);
  return {
    gmailRead: set.has("gmailRead"),
    gmailDraft: set.has("gmailDraft"),
    gmailArchive: set.has("gmailArchive"),
    calendarRead: set.has("calendarRead"),
    calendarCreate: set.has("calendarCreate"),
  };
}

function buildAccount(raw: RawAccount): AccountDefinition {
  const capabilities = buildCapabilities(raw.capabilities);
  const scopes = CAPABILITY_KEYS.filter((key) => capabilities[key])
    .map((key) => SCOPE_URLS[key])
    .filter((url): url is string => Boolean(url));
  return {
    id: raw.id,
    displayName: raw.displayName,
    email: raw.email,
    isDefault: Boolean(raw.isDefault),
    credentials: raw.credentials,
    capabilities,
    scopes,
  };
}

export const ACCOUNT_DEFINITIONS: AccountDefinition[] =
  config.accounts.map(buildAccount);

export const ACCOUNT_IDS: string[] = ACCOUNT_DEFINITIONS.map((a) => a.id);

export const DEFAULT_ACCOUNT_ID: string =
  ACCOUNT_DEFINITIONS.find((a) => a.isDefault)?.id ??
  ACCOUNT_IDS[0] ??
  "";

export function getAccountDefinition(
  id: string,
): AccountDefinition | undefined {
  return ACCOUNT_DEFINITIONS.find((a) => a.id === id);
}

/** Normalizes an untrusted account parameter to a configured account id (defaults). */
export function normalizeAccountId(raw?: unknown): string {
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    const match = ACCOUNT_DEFINITIONS.find((a) => a.id === normalized);
    if (match) return match.id;
  }
  return DEFAULT_ACCOUNT_ID;
}

/** e.g. "'personal', 'work'" — for tool-schema descriptions. */
export function accountIdList(): string {
  return ACCOUNT_DEFINITIONS.map((a) => `'${a.id}'`).join(", ");
}

/** e.g. "'personal' and 'work'" — for prompt prose. */
export function accountLabelList(): string {
  const ids = ACCOUNT_DEFINITIONS.map((a) => `'${a.id}'`);
  if (ids.length <= 1) return ids.join("");
  return `${ids.slice(0, -1).join(", ")} and ${ids[ids.length - 1]}`;
}

/** e.g. "'personal' (personal@example.com), 'work' (work@example.com)". */
export function accountSummary(): string {
  return ACCOUNT_DEFINITIONS.map((a) => `'${a.id}' (${a.email})`).join(", ");
}

/**
 * Returns true when `granted` satisfies `required`, treating the full-access
 * scopes (https://mail.google.com/ and .../auth/calendar) as supersets.
 */
function scopeSatisfies(granted: string[], required: string): boolean {
  if (granted.includes(required)) return true;
  if (required.startsWith("https://www.googleapis.com/auth/gmail.")) {
    return granted.includes(GMAIL_FULL_SCOPE);
  }
  if (required.startsWith("https://www.googleapis.com/auth/calendar")) {
    return granted.includes(CALENDAR_FULL_SCOPE);
  }
  return false;
}

/** Lists which of `required` scopes are missing from a granted-scope list. */
export function missingScopes(
  granted: string[],
  required: readonly string[],
): string[] {
  return required.filter((scope) => !scopeSatisfies(granted, scope));
}
