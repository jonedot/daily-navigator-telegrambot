import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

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

// Single source of truth for accounts, secrets, scopes, and capabilities.
const config = JSON.parse(readFileSync(path.join(rootDir, "accounts.json"), "utf8"));
const SCOPE_URLS = config.scopes ?? {};
const ACCOUNTS = config.accounts ?? [];

const GMAIL_FULL = "https://mail.google.com/";
const CALENDAR_FULL = "https://www.googleapis.com/auth/calendar";

function satisfies(granted, required) {
    if (granted.includes(required)) return true;
    if (required.startsWith("https://www.googleapis.com/auth/gmail.")) return granted.includes(GMAIL_FULL);
    if (required.startsWith("https://www.googleapis.com/auth/calendar")) return granted.includes(CALENDAR_FULL);
    return false;
}

const CAPABILITY_LABELS = {
    gmailRead: "gmail read (search/get)",
    gmailDraft: "gmail draft (create_draft)",
    gmailArchive: "gmail archive (modify INBOX)",
    calendarRead: "calendar read",
    calendarCreate: "calendar create",
};

let hasMissing = false;

for (const def of ACCOUNTS) {
    console.log(`\n--- ${def.id} ---`);
    const clientId = process.env[def.credentials.clientIdEnv];
    const clientSecret = process.env[def.credentials.clientSecretEnv];
    const refreshToken = process.env[def.credentials.refreshTokenEnv];
    if (!clientId || !clientSecret || !refreshToken) {
        console.log("  MISSING credentials in .dev.vars/env — cannot probe.");
        hasMissing = true;
        continue;
    }

    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            client_id: clientId,
            client_secret: clientSecret,
            refresh_token: refreshToken,
            grant_type: "refresh_token",
        }),
    });
    const tokens = await tokenRes.json();
    if (!tokens.access_token) {
        console.log(`  TOKEN REFRESH FAILED (${tokenRes.status}): ${tokens.error_description ?? tokens.error ?? "unknown error"}`);
        console.log(`  Re-authorize with: node get-token.mjs ${def.id}`);
        hasMissing = true;
        continue;
    }

    const expectedEmail =
        process.env[`${def.id.toUpperCase()}_EMAIL`] ?? def.email ?? "";

    let authorizedEmail = "";
    try {
        const profileRes = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", {
            headers: { Authorization: `Bearer ${tokens.access_token}` },
        });
        const profile = await profileRes.json();
        if (typeof profile.emailAddress === "string") authorizedEmail = profile.emailAddress;
    } catch {
        // identity probe is best-effort
    }
    if (authorizedEmail) {
        console.log(`  Authorized address: ${authorizedEmail}`);
        if (expectedEmail && authorizedEmail.toLowerCase() !== expectedEmail.toLowerCase()) {
            console.log(`  MISMATCH: token belongs to ${authorizedEmail}, but "${def.id}" should be ${expectedEmail}.`);
            hasMissing = true;
        }
    } else {
        console.log(`  Authorized address: (could not verify; expected ${expectedEmail || "(unknown)"})`);
    }

    const granted = (tokens.scope ?? "").split(/\s+/).filter(Boolean);
    const enabledCaps = def.capabilities ?? [];
    const capResults = enabledCaps.map((cap) => {
        const scope = SCOPE_URLS[cap];
        const ok = scope ? satisfies(granted, scope) : false;
        return { cap, ok, scope };
    });

    for (const { cap, ok } of capResults) {
        console.log(`  ${ok ? "OK  " : "MISS"} ${CAPABILITY_LABELS[cap] ?? cap}`);
    }
    console.log(`  Granted scopes: ${granted.join(" ") || "(none returned)"}`);

    const missingCaps = capResults.filter((r) => !r.ok);
    if (missingCaps.length > 0) {
        hasMissing = true;
        console.log(`  Missing scopes: ${missingCaps.map((r) => SCOPE_URLS[r.cap] ?? r.cap).join(" ")}`);
        console.log(`  Fix: node get-token.mjs ${def.id}  (sign in as ${expectedEmail || def.id}, approve all scopes)`);
    }
}

console.log(hasMissing ? "\nRESULT: some capabilities are NOT granted." : "\nRESULT: all required scopes granted for every account.");
process.exit(hasMissing ? 1 : 0);
