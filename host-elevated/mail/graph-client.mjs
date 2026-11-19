// Microsoft Graph transport for the mail capability: authorized requests with
// one token retry, JSON $batch (20 per call) with throttling retries, and the
// mail folder tree (paths, well-known folders).
import { HostError } from "../../host/errors.mjs";

export const GRAPH_ROOT = "https://graph.microsoft.com/v1.0";
const BATCH_SIZE = 20;
// Outlook allows four concurrent requests per mailbox; three batches at once
// leave room for the snapshot or another call.
const BATCH_PARALLEL = 1;
const MAX_ATTEMPTS = 4;

export const WELL_KNOWN = Object.freeze({
  inbox: "\\Inbox",
  archive: "\\Archive",
  deleteditems: "\\Trash",
  junkemail: "\\Junk",
  sentitems: "\\Sent",
  drafts: "\\Drafts",
});

function graphError(status, body, what) {
  const inner = body?.error || {};
  const code = status === 404 ? "MAIL_GRAPH_NOT_FOUND"
    : status === 401 || status === 403 ? "MAIL_AUTH_FAILED"
      : status === 429 ? "MAIL_GRAPH_THROTTLED" : "MAIL_GRAPH_FAILED";
  return new HostError(code, `${what} failed: ${status} ${inner.code || ""} ${inner.message || ""}`.trim(), {
    details: { status, graphCode: inner.code || null },
  });
}

const retryDelay = (headers, attempt) => {
  const seconds = Number(headers?.["retry-after"] ?? headers?.get?.("retry-after"));
  return Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds, 30) * 1000 : 500 * 2 ** attempt;
};

export function createGraphClient({ connection, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  async function token() {
    return (await connection.credentials()).accessToken;
  }

  async function raw(method, url, { body, headers = {} } = {}) {
    for (let attempt = 0, refreshed = false; ; attempt += 1) {
      let response;
      try {
        response = await fetchImpl(url.startsWith("http") ? url : GRAPH_ROOT + url, {
          method,
          headers: {
            authorization: `Bearer ${await token()}`,
            accept: "application/json",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
            ...headers,
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      } catch (cause) {
        throw new HostError("MAIL_CONNECT_FAILED", `Microsoft Graph request failed: ${cause?.message || cause}`, { cause });
      }
      if (response.status === 401 && !refreshed) {
        connection.invalidate?.();
        refreshed = true;
        continue;
      }
      if ((response.status === 429 || response.status === 503) && attempt < MAX_ATTEMPTS) {
        await sleep(retryDelay(response.headers, attempt));
        continue;
      }
      const data = response.status === 204 ? null : await response.json().catch(() => null);
      return { status: response.status, data };
    }
  }

  async function request(method, url, options = {}) {
    const { status, data } = await raw(method, url, options);
    if (status >= 400) {
      if (status === 401) connection.invalidate?.();
      throw graphError(status, data, `${method} ${url.split("?")[0]}`);
    }
    return data;
  }

  /**
   * Runs requests through $batch, up to BATCH_PARALLEL batches at a time;
   * returns [{status, body}] in input order.
   */
  async function batch(requests) {
    const results = new Array(requests.length);
    const starts = [];
    for (let start = 0; start < requests.length; start += BATCH_SIZE) starts.push(start);
    let cursor = 0;
    const worker = async () => {
      while (cursor < starts.length) await runBatch(requests, starts[cursor++], results);
    };
    await Promise.all(Array.from({ length: Math.min(BATCH_PARALLEL, starts.length) }, worker));
    return results;
  }

  async function runBatch(requests, start, results) {
    {
      let pending = requests.slice(start, start + BATCH_SIZE).map((item, i) => ({ ...item, index: start + i }));
      for (let attempt = 0; pending.length; attempt += 1) {
        const data = await request("POST", "/$batch", {
          body: {
            requests: pending.map((item) => ({
              id: String(item.index),
              method: item.method,
              url: item.url,
              ...(item.body === undefined ? {} : { body: item.body }),
              headers: {
                ...(item.body === undefined ? {} : { "content-type": "application/json" }),
                // A PATCH reply would otherwise carry the whole message, body included.
                ...(item.method === "PATCH" ? { prefer: "return=minimal" } : {}),
              },
            })),
          },
        });
        const retry = [];
        let wait = 0;
        for (const reply of data?.responses || []) {
          const item = pending.find((p) => String(p.index) === reply.id);
          if (!item) continue;
          if ((reply.status === 429 || reply.status === 503) && attempt < MAX_ATTEMPTS) {
            retry.push(item);
            wait = Math.max(wait, retryDelay(reply.headers, attempt));
          } else {
            results[item.index] = { status: reply.status, body: reply.body ?? null };
          }
        }
        // A request the batch reply does not mention may or may not have run
        // (observed: a whole batch of PATCHes applied, reply lost). Repeat
        // only what is safe to repeat; report the rest as unknown, not failed.
        for (const item of pending) {
          if (results[item.index] || retry.includes(item)) continue;
          if (item.method !== "POST" && attempt < MAX_ATTEMPTS) retry.push(item);
          else results[item.index] = { status: 0, body: { error: { code: "MAIL_BATCH_NO_REPLY" } } };
        }
        pending = retry;
        if (pending.length) await sleep(wait);
      }
    }
  }

  let folderCache = null;

  async function children(url, prefix) {
    const rows = [];
    for (let next = url; next;) {
      const page = await request("GET", next);
      for (const folder of page?.value || []) {
        const path = prefix ? `${prefix}/${folder.displayName}` : folder.displayName;
        rows.push({ id: folder.id, path, name: folder.displayName, messages: folder.totalItemCount ?? null, unseen: folder.unreadItemCount ?? null });
        if (folder.childFolderCount > 0)
          rows.push(...await children(`/me/mailFolders/${encodeURIComponent(folder.id)}/childFolders?$top=100`, path));
      }
      next = page?.["@odata.nextLink"] || null;
    }
    return rows;
  }

  async function folders() {
    if (folderCache) return folderCache;
    const rows = await children("/me/mailFolders?$top=100", "");
    const names = Object.keys(WELL_KNOWN);
    const known = await batch(names.map((name) => ({ method: "GET", url: `/me/mailFolders/${name}?$select=id` })));
    const special = new Map(known.map((reply, i) => [reply.status === 200 ? reply.body?.id : null, WELL_KNOWN[names[i]]]));
    const byName = Object.fromEntries(known.map((reply, i) => [names[i], reply.status === 200 ? reply.body?.id : null]));
    for (const row of rows) row.specialUse = special.get(row.id) || null;
    folderCache = { rows, byName };
    return folderCache;
  }

  /** Resolves a mailbox argument: well-known name, "INBOX", folder path, or id. */
  async function folder(value) {
    const { rows, byName } = await folders();
    const key = String(value).toLowerCase();
    const wellKnownId = byName[key];
    const row = (wellKnownId && rows.find((r) => r.id === wellKnownId))
      || rows.find((r) => r.path.toLowerCase() === key)
      || rows.find((r) => r.id === value);
    if (!row) throw new HostError("MAIL_MAILBOX_OPEN_FAILED", `No Outlook folder ${JSON.stringify(value)}; see mailboxes().`);
    return row;
  }

  async function specialFolder(use) {
    const { rows } = await folders();
    return rows.find((row) => row.specialUse === use) || null;
  }

  return Object.freeze({ request, batch, folders, folder, specialFolder, forgetFolders() { folderCache = null; } });
}
