// One-time interactive user login, independent of Host's agent tool interface.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import { TelegramClient } from "teleproto";
import { StringSession } from "teleproto/sessions";
import { readLocalSecrets } from "../../load-secrets.mjs";

const vars = readLocalSecrets().secrets;
const pick = (key) => String(vars[key] || process.env[key] || "").trim();
const apiId = Number(pick("TELEGRAM_API_ID"));
const apiHash = pick("TELEGRAM_API_HASH");
if (!Number.isSafeInteger(apiId) || apiId <= 0 || !apiHash) {
  console.error("Set TELEGRAM_API_ID and TELEGRAM_API_HASH in secrets.env first.");
  process.exitCode = 1;
} else {
  const cacheRoot = process.env.HOST_ELEVATED_CACHE_DIR
    ? path.resolve(process.env.HOST_ELEVATED_CACHE_DIR)
    : fileURLToPath(new URL("../../.cache/host-elevated/", import.meta.url));
  const sessionFile = path.join(cacheRoot, "telegram", "session.txt");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  // Login is a recovery entrypoint: an invalidated auth key cannot be reused.
  // Always request a fresh authorization instead of loading session.txt.
  const client = new TelegramClient(new StringSession(""), apiId, apiHash, {
    connectionRetries: 3,
  });
  try {
    if (pick("TELEGRAM_SESSION"))
      throw new Error("TELEGRAM_SESSION is configured in secrets.env or the environment and overrides the login cache. Remove this override before logging in again.");
    console.log("Starting a fresh Telegram authorization; the previous cached session will only be replaced after a successful login.");
    await client.start({
      phoneNumber: () => rl.question("Phone (+country code): "),
      password: () => rl.question("Telegram 2FA password: "),
      phoneCode: () => rl.question("Telegram login code: "),
      onError: (err) => console.error("Telegram login:", err.message),
    });
    const me = await client.getMe();
    const newSession = client.session.save();
    if (!newSession) throw new Error("Telegram returned an empty session.");
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    fs.writeFileSync(sessionFile, newSession + "\n", { mode: 0o600 });
    console.log("Logged in as", me?.username || me?.firstName || String(me?.id || "user"));
    console.log("Session saved in ignored Host cache. Reload host.elevated.load('telegram').");
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  } finally {
    await client.disconnect().catch(() => {});
    rl.close();
  }
}
