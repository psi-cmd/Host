// Daily rules sweep, run outside Host (Windows Task Scheduler):
//   node host-elevated/mail/sweep.mjs [account ...]
// For every account with saved rules (default: all of them) it sorts what the
// server rules missed in the inbox, then moves messages older than a rule's
// expireDays to Trash. Appends a line per account to .cache/host-elevated/mail/sweep.log.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readLocalSecrets } from "../../load-secrets.mjs";
import createMail from "./create.mjs";

const ROUNDS = 10;
const cacheDir = path.join(process.env.HOST_ELEVATED_CACHE_DIR
  ? path.resolve(process.env.HOST_ELEVATED_CACHE_DIR)
  : fileURLToPath(new URL("../../.cache/host-elevated/", import.meta.url)), "mail");
const log = (line) => fs.appendFileSync(path.join(cacheDir, "sweep.log"), `${new Date().toISOString()} ${line}\n`);

async function untilComplete(work) {
  let moved = 0;
  for (let round = 0; round < ROUNDS; round += 1) {
    const result = await work();
    moved += result.results.reduce((sum, r) => sum + (r.action === "markRead" ? 0 : r.count || 0), 0);
    if (result.complete) return { moved, complete: true };
  }
  return { moved, complete: false };
}

async function sweep(account, secrets) {
  const mail = await createMail({ secrets, cacheDir, background: null }, { account });
  try {
    if (!mail.rules().rules.length) return null;
    const sorted = await untilComplete(() => mail.applyRules({ mailboxes: ["INBOX"], seconds: 300 }));
    const expired = await untilComplete(() => mail.expire({ seconds: 300 }));
    return { sorted: sorted.moved, expired: expired.moved, complete: sorted.complete && expired.complete };
  } finally {
    await mail.disconnect?.();
  }
}

async function main(names) {
  const { secrets } = readLocalSecrets();
  const rulesDir = path.join(cacheDir, "rules");
  // Accounts reached through a web page ("page-<profile>") need that page
  // connected, which a scheduled run does not have.
  const accounts = names.length ? names : (fs.existsSync(rulesDir) ? fs.readdirSync(rulesDir) : [])
    .filter((f) => f.endsWith(".json") && !f.startsWith("page-")).map((f) => f.slice(0, -5));
  let failed = 0;
  for (const account of accounts) {
    try {
      const result = await sweep(account, secrets);
      if (result) log(`${account} sorted=${result.sorted} expired=${result.expired}${result.complete ? "" : " incomplete"}`);
    } catch (error) {
      failed += 1;
      log(`${account} failed: ${error?.code || ""} ${error?.message || error}`.replace(/\s+/g, " "));
    }
  }
  return failed ? 1 : 0;
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
  console.error(error?.message || error);
  process.exitCode = 1;
});
