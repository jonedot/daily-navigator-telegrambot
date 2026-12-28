import http from "node:http";
import { exec } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

// Minimal .dev.vars / .env loader (no dotenv dependency).
// This script lives at the repo root.
const rootDir = path.dirname(fileURLToPath(import.meta.url));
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
const config = JSON.parse(
  readFileSync(path.join(rootDir, "accounts.json"), "utf8"),
);
const SCOPE_URLS = config.scopes ?? {};
const ACCOUNTS = config.accounts ?? [];

const ACCOUNT = (process.argv[2] ?? config.defaultAccountId ?? "").trim().toLowerCase();
const def = ACCOUNTS.find((a) => a.id === ACCOUNT);
if (!def) {
  console.error(
    `Usage: node get-token.mjs <${ACCOUNTS.map((a) => a.id).join("|")}> (got "${ACCOUNT}")`,
  );
  process.exit(1);
}

const CLIENT_ID = process.env[def.credentials.clientIdEnv];
const CLIENT_SECRET = process.env[def.credentials.clientSecretEnv];
const REFRESH_SECRET_NAME = def.credentials.refreshTokenEnv;
const EXPECTED_EMAIL =
  process.env[`${def.id.toUpperCase()}_EMAIL`] ?? def.email ?? "";

if (!CLIENT_ID || !CLIENT_SECRET) {
  console.error(
    `Missing OAuth client credentials for "${def.id}". Set ${def.credentials.clientIdEnv} / ${def.credentials.clientSecretEnv} in .dev.vars (or the environment), then re-run: node get-token.mjs ${def.id}`,
  );
  process.exit(1);
}

const REDIRECT_URI = "http://127.0.0.1:53682/callback";
// Scopes come from the account's enabled capabilities in accounts.json.
// Deliberately no gmail.send / full-access scope: the bot must never auto-send mail.
const SCOPES = [
  ...new Set(
    (def.capabilities ?? []).map((cap) => SCOPE_URLS[cap]).filter(Boolean),
  ),
].join(" ");

const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
authUrl.searchParams.set("client_id", CLIENT_ID);
authUrl.searchParams.set("redirect_uri", REDIRECT_URI);
authUrl.searchParams.set("response_type", "code");
authUrl.searchParams.set("scope", SCOPES);
authUrl.searchParams.set("access_type", "offline");
// select_account forces the Google account chooser so a browser already signed
// into another account cannot silently authorize the wrong one. login_hint
// only pre-selects; it does not override the chooser.
authUrl.searchParams.set("prompt", "select_account consent");
if (EXPECTED_EMAIL) authUrl.searchParams.set("login_hint", EXPECTED_EMAIL);

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url, REDIRECT_URI);
  if (reqUrl.pathname !== "/callback") return;

  const code = reqUrl.searchParams.get("code");
  const error = reqUrl.searchParams.get("error");
  if (!code) {
    res.end(`Authorization failed: ${error ?? "no code returned."}`);
    console.error(`Authorization failed: ${error ?? "no code returned."}`);
    server.close();
    process.exit(1);
  }

  try {
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        redirect_uri: REDIRECT_URI,
        grant_type: "authorization_code",
      }),
    });
    const tokens = await tokenRes.json();
    if (!tokens.refresh_token) {
      res.end("No refresh token returned. Check the terminal output.");
      console.error("Token exchange failed:", tokens);
      server.close();
      process.exit(1);
    }

    // Verify which Google account actually authorized before trusting the token.
    let authorizedEmail = "";
    try {
      const profileRes = await fetch(
        "https://gmail.googleapis.com/gmail/v1/users/me/profile",
        { headers: { Authorization: `Bearer ${tokens.access_token}` } },
      );
      const profile = await profileRes.json();
      if (typeof profile.emailAddress === "string") {
        authorizedEmail = profile.emailAddress;
      }
    } catch (err) {
      console.warn("Could not verify authorized account:", err);
    }

    if (!authorizedEmail) {
      res.end("Could not verify the authorized account. Check the terminal output.");
      console.error(
        "\nERROR: could not verify the authorized account (no email from Gmail profile).",
      );
      console.error("No token was stored. Re-run and approve as the correct account.\n");
      server.close();
      process.exit(1);
    }

    if (EXPECTED_EMAIL && authorizedEmail.toLowerCase() !== EXPECTED_EMAIL.toLowerCase()) {
      res.end(
        `Wrong account authorized: ${authorizedEmail}. Re-run and sign in as "${def.id}".`,
      );
      console.error(
        `\nERROR: you requested "${def.id}" (${EXPECTED_EMAIL}) but the browser authorized "${authorizedEmail}".`,
      );
      console.error(
        "The wrong Google account signed in. No token was stored. Re-run, then pick the",
      );
      console.error(
        `correct account in the chooser (or use a private window / sign out of the other account).\n`,
      );
      server.close();
      process.exit(1);
    }

    console.log(`Authorized account: ${authorizedEmail}`);
    console.log(`\n=== ${def.id.toUpperCase()} REFRESH TOKEN ===`);
    console.log(tokens.refresh_token);
    console.log(`Granted scopes: ${tokens.scope ?? "(not returned)"}`);
    console.log("===============================\n");
    console.log(`Store it with: npx wrangler secret put ${REFRESH_SECRET_NAME}`);
    console.log(`(or set ${REFRESH_SECRET_NAME} in .dev.vars for local dev)\n`);

    res.end("Success! You can close this tab and check your terminal.");
    server.close();
    process.exit(0);
  } catch (err) {
    res.end("Token exchange failed. Check the terminal output.");
    console.error("Token exchange failed:", err);
    server.close();
    process.exit(1);
  }
});

server.listen(53682, "127.0.0.1", () => {
  console.log(`Opening browser for Google sign-in (${def.id})...`);
  console.log(`In the Google chooser, pick the "${def.id}" account and approve all requested scopes.`);
  console.log(`If "${def.id}" is not listed, add it under the browser's Google account switcher first.`);
  exec(`start "" "${authUrl.toString()}"`);
});
