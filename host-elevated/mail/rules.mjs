// Persistent sorting rules for one mail account. The rules live in the ignored
// Host cache (they name real senders); syncRules() mirrors them as server-side
// rules so new mail is sorted on arrival (Gmail filters, Outlook inbox rules),
// applyRules() sorts the mail already there, and expire() moves messages older
// than a rule's expireDays to Trash (neither server can expire by age).
import fs from "node:fs";
import path from "node:path";
import { HostError } from "#host/errors.mjs";
import { createGraphClient } from "./graph-client.mjs";
import { mailboxPath, writeFields } from "./normalize.mjs";
import { BUDGET_MS, secondsOf, withBudget } from "./operations.mjs";

export const RULE_PREFIX = "Host: ";
const GMAIL_ROOT = "https://gmail.googleapis.com/gmail/v1/users/me/";
const DAY_MS = 86_400_000;
// Applying stops starting new work this close to the end of its budget.
const RESERVE_MS = 2_000;
// An Outlook classification is reused by later applyRules calls this long.
const PLAN_MAX_MS = 6 * 3600_000;

const strings = (value, name) => {
  if (!Array.isArray(value) || !value.length || value.some((v) => typeof v !== "string" || !v.trim() || /[\r\n"()]/.test(v)))
    throw new TypeError(`${name} must be a non-empty array of strings without quotes, parentheses or line breaks.`);
  return [...new Set(value.map((v) => v.trim()))];
};

/**
 * Validates a rule list. A rule matches by sender (`from`: address fragments)
 * or by subject (`subject`: phrases), files the message under `folder`, and by
 * default marks it read and keeps it out of the inbox.
 */
export function normalizeRules(list) {
  if (!Array.isArray(list)) throw new TypeError("rules must be an array.");
  const names = new Set();
  return list.map((rule, i) => {
    writeFields(rule, "rules[" + i + "]", ["name", "from", "subject", "folder", "markRead", "skipInbox", "expireDays"]);
    const name = typeof rule.name === "string" ? rule.name.trim() : "";
    if (!name || name.length > 200) throw new TypeError(`rules[${i}].name must be a non-empty string.`);
    if (names.has(name.toLowerCase())) throw new TypeError(`Rule name ${JSON.stringify(name)} is used twice.`);
    names.add(name.toLowerCase());
    if (Boolean(rule.from) === Boolean(rule.subject)) throw new TypeError(`Rule ${name} needs exactly one of from or subject.`);
    const folder = typeof rule.folder === "string" ? rule.folder.split("/").map((p) => p.trim()).filter(Boolean).join("/") : "";
    if (!folder || folder.includes('"')) throw new TypeError(`Rule ${name} needs a folder (without quotes).`);
    if (rule.expireDays !== undefined && (!Number.isInteger(rule.expireDays) || rule.expireDays < 1 || rule.expireDays > 3650))
      throw new TypeError(`Rule ${name}: expireDays must be an integer between 1 and 3650.`);
    for (const key of ["markRead", "skipInbox"])
      if (rule[key] !== undefined && typeof rule[key] !== "boolean") throw new TypeError(`Rule ${name}: ${key} must be a boolean.`);
    return {
      name,
      ...(rule.from ? { from: strings(rule.from, `Rule ${name}: from`).map((v) => v.toLowerCase()) } : { subject: strings(rule.subject, `Rule ${name}: subject`) }),
      folder,
      markRead: rule.markRead ?? true,
      skipInbox: rule.skipInbox ?? true,
      ...(rule.expireDays ? { expireDays: rule.expireDays } : {}),
    };
  });
}

export function openRuleStore(cacheDir, account) {
  const file = cacheDir ? path.join(cacheDir, "rules", `${account}.json`) : null;
  let memory = { rules: [], server: {} };
  return {
    load() {
      if (!file) return memory;
      try { return { rules: [], server: {}, ...JSON.parse(fs.readFileSync(file, "utf8")) }; } catch (error) {
        if (error.code === "ENOENT") return { rules: [], server: {} };
        throw error;
      }
    },
    save(state) {
      if (!file) { memory = state; return; }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2)}\n`);
    },
  };
}

const phrase = (value) => (/\s/.test(value) ? `"${value}"` : value);
/** Gmail search text of a rule; the filter and applyRules use the same text. */
export function gmailQuery(rule) {
  return rule.from ? `from:(${rule.from.join(" OR ")})` : `subject:(${rule.subject.map(phrase).join(" OR ")})`;
}

/** Whether a Graph message matches a rule (substrings, as Outlook rules match). */
export function matchesRule(rule, message) {
  if (rule.from) {
    const address = String(message.from?.emailAddress?.address || "").toLowerCase();
    return rule.from.some((needle) => address.includes(needle));
  }
  const subject = String(message.subject || "").toLowerCase();
  return rule.subject.some((needle) => subject.includes(needle.toLowerCase()));
}

const sameSet = (a = [], b = []) => a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

function gmailApi(connection, fetchImpl) {
  return async function call(method, url, body) {
    for (let refreshed = false; ;) {
      const { accessToken } = await connection.credentials();
      const response = await fetchImpl(GMAIL_ROOT + url, {
        method,
        headers: { authorization: `Bearer ${accessToken}`, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (response.status === 401 && !refreshed) { connection.invalidate?.(); refreshed = true; continue; }
      const data = response.status === 204 ? null : await response.json().catch(() => null);
      if (response.status < 400) return data;
      const reason = data?.error?.message || "";
      if (response.status === 403 && /scope|insufficient/i.test(reason))
        throw new HostError("MAIL_RULES_NOT_GRANTED", `Gmail refused to manage filters (${reason}); run npm run mail:login -- gmail ${connection.account} again.`);
      if (response.status === 403 && /has not been used|disabled/i.test(reason))
        throw new HostError("MAIL_RULES_API_DISABLED", `Enable the Gmail API for the OAuth client's Google Cloud project: ${reason}`);
      throw new HostError("MAIL_RULES_SYNC_FAILED", `Gmail ${method} ${url.split("?")[0]} failed: ${response.status} ${reason}`.trim(), { details: { status: response.status } });
    }
  };
}

async function syncGmail({ connection, fetchImpl }, rules, state) {
  const call = gmailApi(connection, fetchImpl);
  const labels = new Map(((await call("GET", "labels"))?.labels || []).map((l) => [l.name.toLowerCase(), l.id]));
  const labelsCreated = [];
  async function labelId(name) {
    const parts = name.split("/");
    for (let depth = 1; depth <= parts.length; depth += 1) {
      const prefix = parts.slice(0, depth).join("/");
      if (labels.has(prefix.toLowerCase())) continue;
      const created = await call("POST", "labels", { name: prefix, labelListVisibility: "labelShow", messageListVisibility: "show" });
      labels.set(prefix.toLowerCase(), created.id);
      labelsCreated.push(prefix);
    }
    return labels.get(name.toLowerCase());
  }
  const existing = (await call("GET", "settings/filters"))?.filter || [];
  const ours = new Set(Object.values(state.server.gmailFilters || {}));
  const filters = {};
  const result = { created: [], kept: [], deleted: 0 };
  for (const rule of rules) {
    const action = {
      addLabelIds: [await labelId(rule.folder)],
      removeLabelIds: [...(rule.skipInbox ? ["INBOX"] : []), ...(rule.markRead ? ["UNREAD"] : [])],
    };
    const query = gmailQuery(rule);
    const match = existing.find((f) => f.criteria?.query === query && !f.criteria.from && !f.criteria.subject
      && sameSet(f.action?.addLabelIds, action.addLabelIds) && sameSet(f.action?.removeLabelIds, action.removeLabelIds) && !f.action?.forward);
    if (match) { filters[rule.name] = match.id; result.kept.push(rule.name); continue; }
    const created = await call("POST", "settings/filters", { criteria: { query }, action });
    filters[rule.name] = created.id;
    result.created.push(rule.name);
  }
  const keep = new Set(Object.values(filters));
  for (const id of ours) {
    if (keep.has(id) || !existing.some((f) => f.id === id)) continue;
    await call("DELETE", `settings/filters/${encodeURIComponent(id)}`);
    result.deleted += 1;
  }
  state.server.gmailFilters = filters;
  return { ...result, labelsCreated };
}

async function syncGraph({ connection, fetchImpl, cap }, rules) {
  for (const folder of new Set(rules.map((r) => r.folder))) await cap.createMailbox(folder);
  const graph = createGraphClient({ connection, fetchImpl });
  const base = "/me/mailFolders/inbox/messageRules";
  const existing = (await graph.request("GET", base))?.value || [];
  const ours = new Map(existing.filter((r) => r.displayName?.startsWith(RULE_PREFIX)).map((r) => [r.displayName, r]));
  // Host rules run after the account's own rules.
  let sequence = Math.max(0, ...existing.filter((r) => !ours.has(r.displayName)).map((r) => r.sequence || 0));
  const result = { created: [], updated: [], deleted: 0 };
  const wanted = new Set();
  for (const rule of rules) {
    const folderId = (await graph.folder(rule.folder)).id;
    const displayName = RULE_PREFIX + rule.name;
    wanted.add(displayName);
    const body = {
      displayName,
      sequence: ++sequence,
      isEnabled: true,
      conditions: rule.from ? { senderContains: rule.from } : { subjectContains: rule.subject },
      actions: {
        ...(rule.skipInbox ? { moveToFolder: folderId } : { copyToFolder: folderId }),
        ...(rule.markRead ? { markAsRead: true } : {}),
        stopProcessingRules: true,
      },
    };
    const current = ours.get(displayName);
    if (current) {
      await graph.request("PATCH", `${base}/${encodeURIComponent(current.id)}`, { body });
      result.updated.push(rule.name);
    } else {
      await graph.request("POST", base, { body });
      result.created.push(rule.name);
    }
  }
  for (const [name, rule] of ours) {
    if (wanted.has(name)) continue;
    await graph.request("DELETE", `${base}/${encodeURIComponent(rule.id)}`);
    result.deleted += 1;
  }
  return result;
}

/**
 * Adds rules(), setRules(), syncRules(), applyRules() and expire() to a mail
 * capability built on `connection`.
 */
export function withRules(cap, { connection, cacheDir, background = null, fetchImpl = fetch, now = Date.now }) {
  const store = connection ? openRuleStore(cacheDir, connection.account) : null;
  const graphApi = connection?.api === "graph";
  const need = () => {
    if (!store) throw new HostError("MAIL_CONFIG_REQUIRED", "No mail account is loaded.");
    return store.load();
  };

  // Builds and runs write steps (functions of the seconds left) until one is
  // incomplete or the budget is spent; the caller repeats the call to continue.
  async function runSteps(build, opts) {
    const ms = secondsOf(opts);
    const results = [];
    return withBudget(background, ms, async (execution) => {
      const ends = execution && ms == null ? Infinity : Date.now() + (ms ?? BUDGET_MS);
      for (const step of await build()) {
        execution?.signal.throwIfAborted();
        const left = ends - Date.now() - RESERVE_MS;
        if (left < 1_000) return { complete: false, reason: "budget_exhausted", results };
        const report = await step(left === Infinity ? undefined : Math.floor(left / 1000));
        if (report) results.push(report);
        if (report && report.complete === false) return { complete: false, reason: "step_incomplete", results };
      }
      return { complete: true, results };
    });
  }

  const brief = (rule, report) => ({ rule, action: report.action, mailbox: report.mailbox, ...(report.target ? { target: report.target } : {}), op: report.op, count: report.count, complete: report.complete, pending: report.pending, ...(report.failedCount ? { failedCount: report.failedCount } : {}) });

  async function gmailAllMail() {
    const { mailboxes } = await cap.mailboxes({ counts: false });
    return mailboxes.find((m) => m.specialUse === "\\All")?.path || "[Gmail]/All Mail";
  }

  // Gmail: the server search is the filter's own query, run per rule.
  // Labelling selects only matches still missing the label, so a repeat is cheap.
  async function gmailSteps(rules, { mailboxes }) {
    const sources = mailboxes ?? [await gmailAllMail()];
    const steps = [];
    for (const rule of rules) {
      const gmraw = gmailQuery(rule);
      const unlabelled = { gmraw: `(${gmraw}) -label:"${rule.folder}"` };
      for (const mailbox of sources) {
        steps.push(async (seconds) => brief(rule.name, await cap.label({ query: unlabelled }, { add: [rule.folder] }, { mailbox, seconds })));
        if (rule.markRead) steps.push(async (seconds) => brief(rule.name, await cap.markRead({ query: { gmraw, seen: false } }, { mailbox, seconds })));
      }
      if (rule.skipInbox && (!mailboxes || sources.some((box) => box.toUpperCase() === "INBOX")))
        steps.push(async (seconds) => brief(rule.name, await cap.archive({ query: { gmraw } }, { mailbox: "INBOX", seconds })));
    }
    return steps;
  }

  // Outlook: one scan per source folder, classified here into id-list writes.
  // The plan is saved, so a call that runs out of time continues it next
  // time (resuming each write's operation) instead of scanning again.
  async function graphSteps(rules, { mailboxes = ["INBOX"] }, state) {
    const key = JSON.stringify(mailboxes);
    const saved = state.plan;
    const fresh = saved && saved.key === key && now() - Date.parse(saved.createdAt) < PLAN_MAX_MS;
    if (!fresh) state.plan = { key, createdAt: new Date(now()).toISOString(), steps: await classify(rules, mailboxes) };
    store.save(state);
    return state.plan.steps.filter((step) => !step.done).map((step) => async (seconds) => {
      let report;
      try {
        report = step.op
          ? await cap.resume(step.op, { seconds })
          : step.kind === "markRead"
            ? await cap.markRead(step.ids, { mailbox: step.mailbox, seconds })
            : await cap.move(step.ids, step.target, { mailbox: step.mailbox, seconds });
      } catch (error) {
        // A partial write already has a snapshot, even if cancellation
        // prevented this first call from returning a report.
        if (!step.op && error.details?.op) {
          step.op = error.details.op;
          store.save(state);
        }
        throw error;
      }
      step.op = report.op;
      step.done = report.complete !== false;
      store.save(state);
      return brief(step.rule, report);
    });
  }

  async function classify(rules, mailboxes) {
    const signal = background?.execution?.current()?.signal;
    for (const folder of new Set(rules.map((r) => r.folder))) {
      signal?.throwIfAborted();
      await cap.createMailbox(folder);
    }
    const graph = createGraphClient({ connection, fetchImpl });
    const steps = [];
    for (const name of mailboxes) {
      const source = await graph.folder(name);
      const groups = new Map();
      for (let next = `/me/mailFolders/${encodeURIComponent(source.id)}/messages?$select=id,from,subject,isRead&$top=1000`; next;) {
        signal?.throwIfAborted();
        const page = await graph.request("GET", next);
        for (const message of page?.value || []) {
          const rule = rules.find((r) => matchesRule(r, message));
          if (!rule || rule.folder.toLowerCase() === source.path.toLowerCase()) continue;
          const group = groups.get(rule) || groups.set(rule, { all: [], unread: [] }).get(rule);
          group.all.push(message.id);
          if (!message.isRead) group.unread.push(message.id);
        }
        next = page?.["@odata.nextLink"] || null;
      }
      for (const [rule, group] of groups) {
        if (rule.markRead && group.unread.length) steps.push({ rule: rule.name, kind: "markRead", mailbox: source.path, ids: group.unread });
        if (rule.skipInbox || source.specialUse !== "\\Inbox") steps.push({ rule: rule.name, kind: "move", mailbox: source.path, target: rule.folder, ids: group.all });
      }
    }
    return steps;
  }

  return Object.freeze({
    ...cap,

    rules() {
      const state = need();
      return { account: connection.account, rules: state.rules, synced: state.syncedAt || null };
    },

    /** Replaces the saved rules; syncRules() then mirrors them on the server. */
    setRules(list) {
      const state = need();
      state.rules = normalizeRules(list);
      state.syncedAt = null;
      delete state.plan;
      store.save(state);
      return { account: connection.account, count: state.rules.length, synced: false };
    },

    async syncRules(...args) {
      if (args.length) throw new TypeError("syncRules() takes no arguments.");
      const state = need();
      if (connection.canManageRules === false)
        throw new HostError("MAIL_RULES_NOT_GRANTED", `Account ${connection.account} has no grant for managing server rules; run npm run mail:login -- ${connection.provider} ${connection.account} again.`);
      const result = graphApi ? await syncGraph({ connection, fetchImpl, cap }, state.rules) : await syncGmail({ connection, fetchImpl }, state.rules, state);
      state.syncedAt = new Date(now()).toISOString();
      store.save(state);
      return { action: "syncRules", account: connection.account, server: graphApi ? "outlook-rules" : "gmail-filters", ...result };
    },

    /**
     * Sorts existing mail by the saved rules. Gmail: every match in All Mail
     * is labelled (and marked read), then archived from the inbox; with
     * { mailboxes } only those are looked at. Outlook: matches in `mailboxes`
     * (default the inbox) are marked read and moved. Repeat while complete is false.
     */
    async applyRules(opts) {
      const { mailboxes: input, seconds } = writeFields(opts, "applyRules", ["mailboxes", "seconds"]);
      const state = need();
      if (input !== undefined && (!Array.isArray(input) || !input.length)) throw new TypeError("mailboxes must be a non-empty array.");
      const mailboxes = input && [...new Set(Array.from(input, (box) => mailboxPath(box)))];
      const build = () => (graphApi ? graphSteps(state.rules, { mailboxes }, state) : gmailSteps(state.rules, { mailboxes }));
      const result = await runSteps(build, { seconds });
      if (graphApi && result.complete) { delete state.plan; store.save(state); }
      return { action: "applyRules", ...result };
    },

    /** Moves messages older than each rule's expireDays from its folder to Trash. */
    async expire(opts) {
      const { seconds, dryRun } = writeFields(opts, "expire", ["seconds", "dryRun"]);
      if (dryRun !== undefined && dryRun !== false) {
        throw new HostError("MAIL_DRY_RUN_UNSUPPORTED", "expire() does not support dryRun. Use search() to inspect candidates before running expire().");
      }
      const { rules } = need();
      const steps = rules.filter((r) => r.expireDays).map((rule) => async (left) => {
        const before = new Date(now() - rule.expireDays * DAY_MS).toISOString();
        try {
          return brief(rule.name, await cap.trash({ query: { before } }, { mailbox: rule.folder, seconds: left }));
        } catch (error) {
          // Nothing was ever filed there yet.
          if (error?.code === "MAIL_MAILBOX_OPEN_FAILED") return null;
          throw error;
        }
      });
      return { action: "expire", ...(await runSteps(async () => steps, { seconds })) };
    },
  });
}
