// Mail through a signed-in Outlook web page: an interactive HostLink (or CDP)
// JavaScript profile on outlook.cloud.microsoft / outlook.office.com runs the
// requests itself, with the access token the page already holds for
// outlook.office.com. This reaches mailboxes whose organization does not let
// a third-party app sign in (a school's Microsoft 365).
//
// The page's token works with the Outlook REST API (/api/v2.0), which mirrors
// Microsoft Graph's mail model with PascalCase names. pageFetch() is a fetch
// for graph-client.mjs: it maps Graph URLs and camelCase bodies onto the page's
// REST API and maps the replies back, and runs a $batch as one page round trip,
// so the Graph backend (graph.mjs) works unchanged. The token never leaves the
// page.
import { HostError } from "../../host/errors.mjs";
import { GRAPH_ROOT } from "./graph-client.mjs";

export const OUTLOOK_PAGE_HOSTS = /^(outlook\.cloud\.microsoft|outlook\.office\.com|outlook\.office365\.com)$/i;
const API_PATH = "/api/v2.0";
const PAGE_TIMEOUT_MS = 120_000;
// Outlook allows four concurrent requests per mailbox.
const PAGE_PARALLEL = 4;

const ATTACHMENT_TYPES = [["#microsoft.graph.fileAttachment", "#Microsoft.OutlookServices.FileAttachment"]];

const upperFirst = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const lowerFirst = (s) => s.charAt(0).toLowerCase() + s.slice(1);

function mapKeys(value, rename, mapValue) {
  if (Array.isArray(value)) return value.map((item) => mapKeys(item, rename, mapValue));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    const name = key.startsWith("@") ? key : rename(key);
    return [name, mapValue(name, mapKeys(item, rename, mapValue))];
  }));
}

/** Graph request body -> Outlook REST body. */
export function toRest(body) {
  return mapKeys(body, upperFirst, (key, value) => {
    if (typeof value !== "string") return value;
    if (key === "FlagStatus" || key === "Importance") return upperFirst(value);
    if (key === "ContentType" && /^(html|text)$/i.test(value)) return value.toLowerCase() === "html" ? "HTML" : "Text";
    if (key === "@odata.type") return ATTACHMENT_TYPES.find(([graph]) => graph.toLowerCase() === value.toLowerCase())?.[1] ?? value;
    return value;
  });
}

/** Outlook REST reply -> the Graph shape graph.mjs reads. */
export function fromRest(body) {
  return mapKeys(body, lowerFirst, (key, value) => {
    if (typeof value !== "string") return value;
    if (key === "flagStatus" || key === "importance") return lowerFirst(value);
    if (key === "contentType" && /^(html|text)$/i.test(value)) return value.toLowerCase();
    if (key === "@odata.type") return ATTACHMENT_TYPES.find(([, rest]) => rest.toLowerCase() === value.toLowerCase())?.[0] ?? value;
    return value;
  });
}

/** The REST path (from /me…) of a Graph or page API URL; null for other URLs. */
export function restPath(url) {
  const text = String(url);
  if (text.startsWith(GRAPH_ROOT)) return text.slice(GRAPH_ROOT.length);
  if (text.startsWith("/")) return text;
  const at = text.indexOf(API_PATH + "/");
  return at >= 0 && /^https:\/\/[^/]+\.(microsoft|office|office365)\.com\b|^https:\/\/outlook\.cloud\.microsoft\b/i.test(text) ? text.slice(at + API_PATH.length) : null;
}

// Runs in the page: finds the page's outlook.office.com mail token and sends
// each request to the page's own /api/v2.0. Returns only statuses and bodies.
const PAGE_RUNNER = `async (requests, parallel) => {
  let token = null, expires = 0;
  for (const key of Object.keys(localStorage)) {
    let item; try { item = JSON.parse(localStorage.getItem(key)); } catch { continue; }
    if (!item || item.credentialType !== "AccessToken" || !/https:\\/\\/outlook\\.office\\.com\\/Mail\\.ReadWrite/i.test(item.target || "")) continue;
    const until = Number(item.expiresOn) * 1000;
    if (until > Date.now() + 60000 && until > expires) { token = item.secret; expires = until; }
  }
  if (!token) return { error: "token" };
  const results = new Array(requests.length);
  let next = 0;
  const worker = async () => {
    while (next < requests.length) {
      const i = next++;
      const r = requests[i];
      try {
        const response = await fetch(location.origin + ${JSON.stringify(API_PATH)} + r.path, {
          method: r.method,
          headers: { ...r.headers, authorization: "Bearer " + token, accept: "application/json" },
          ...(r.body === undefined ? {} : { body: r.body }),
        });
        let text = response.status === 204 ? "" : await response.text();
        // Each message's @odata.id / @odata.etag is about a quarter of a page; nothing reads them.
        if (text.charAt(0) === "{") {
          try {
            const data = JSON.parse(text);
            for (const item of Array.isArray(data.value) ? data.value : [data]) { delete item["@odata.id"]; delete item["@odata.etag"]; }
            text = JSON.stringify(data);
          } catch {}
        }
        results[i] = { status: response.status, retryAfter: response.headers.get("retry-after"), text };
      } catch (error) {
        results[i] = { status: 0, error: String(error && error.message || error) };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(parallel, requests.length) }, worker));
  return { results, origin: location.origin };
}`;

/** Checks that `on` is an interactive profile on an Outlook web page. */
export async function probeOutlookPage(host, on) {
  let result;
  try {
    result = await host.run({ on, timeoutMs: 15_000 }, "({ host: location.host, href: location.href })");
  } catch (cause) {
    throw new HostError("MAIL_PAGE_UNAVAILABLE", `Profile ${on} is not a connected JavaScript page: ${cause?.message || cause}`, { cause });
  }
  const pageHost = result?.value?.host;
  if (result?.status !== 0 || !pageHost)
    throw new HostError("MAIL_PAGE_UNAVAILABLE", `Profile ${on} did not answer like a web page${result?.stderr ? `: ${result.stderr}` : "."}`);
  if (!OUTLOOK_PAGE_HOSTS.test(pageHost))
    throw new HostError("MAIL_PAGE_UNSUPPORTED", `Profile ${on} is on ${pageHost}; mail through a page supports Outlook on the web (outlook.cloud.microsoft, outlook.office.com).`, { details: { host: pageHost } });
  return { host: pageHost };
}

const DISCONNECTED = /disconnected|not connected|no longer exposes|unknown profile|profile .* not found|is not an environment/i;
const RECONNECT_ATTEMPTS = 5;
const RECONNECT_WAIT_MS = 2_000;

/** A fetch for graph-client.mjs that runs every request inside the page. */
export function pageFetch({ host, on, timeoutMs = PAGE_TIMEOUT_MS, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  async function inPage(requests) {
    let result;
    // The HostLink transport drops and reconnects now and then while the page
    // lives on; wait for it. A repeated batch is safe: flag writes are
    // idempotent and an already-moved message's old id answers 404 (missing).
    for (let attempt = 1; ; attempt += 1) {
      try {
        result = await host.run({ on, timeoutMs }, `(${PAGE_RUNNER})(${JSON.stringify(requests)}, ${PAGE_PARALLEL})`);
        if (result?.status !== 0 && DISCONNECTED.test(`${result?.stderr || ""} ${result?.error?.message || ""}`)) throw new Error(result?.error?.message || result?.stderr);
        break;
      } catch (cause) {
        if (DISCONNECTED.test(String(cause?.message || cause)) && attempt < RECONNECT_ATTEMPTS) { await sleep(RECONNECT_WAIT_MS * attempt); continue; }
        throw new HostError("MAIL_PAGE_UNAVAILABLE", `The Outlook page (profile ${on}) is gone: ${cause?.message || cause}. Reconnect it and load mail again.`, { cause });
      }
    }
    if (result?.status !== 0) {
      const reason = result?.stderr || result?.error?.message || (result?.error ? JSON.stringify(result.error) : `status ${result?.status}`);
      throw new HostError("MAIL_PAGE_UNAVAILABLE", `The Outlook page (profile ${on}) failed to run the request: ${reason}`, { details: { status: result?.status ?? null } });
    }
    if (result.value?.error === "token")
      throw new HostError("MAIL_PAGE_TOKEN_MISSING", "The Outlook page holds no current mail token; use the page (or reload it and reconnect) so it renews its sign-in.");
    return result.value.results;
  }

  const request = (method, path, headers = {}, body) => ({
    method,
    path,
    headers: Object.fromEntries(Object.entries(headers).filter(([name]) => !/^(authorization|accept)$/i.test(name))),
    ...(body === undefined ? {} : { body: JSON.stringify(toRest(body)) }),
  });

  const parse = (text) => {
    if (!text) return null;
    try { return fromRest(JSON.parse(text)); } catch { return null; }
  };

  const response = (status, data, retryAfter = null) => ({
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => (String(name).toLowerCase() === "retry-after" ? retryAfter : null) },
    json: async () => data,
  });

  return async function fetchImpl(url, init = {}) {
    const path = restPath(url);
    if (path === null) throw new TypeError(`The Outlook page cannot fetch ${url}.`);
    const method = init.method || "GET";
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    const headers = Object.fromEntries(Object.entries(init.headers || {}));
    if (method === "POST" && path === "/$batch") {
      // Outlook REST has no JSON $batch: the page runs the items itself.
      const items = body?.requests || [];
      const results = await inPage(items.map((item) => request(item.method, restPath(item.url), item.headers, item.body)));
      return response(200, {
        responses: results.map((result, i) => ({
          id: items[i].id,
          status: result.status,
          headers: result.retryAfter ? { "retry-after": result.retryAfter } : {},
          body: result.status ? parse(result.text) : { error: { code: "MAIL_PAGE_FETCH_FAILED", message: result.error } },
        })),
      });
    }
    const [result] = await inPage([request(method, path, headers, body)]);
    if (!result.status) throw new TypeError(`fetch failed in the Outlook page: ${result.error}`);
    return response(result.status, parse(result.text), result.retryAfter);
  };
}

/** A connection for graph.mjs backed by the page (see pageFetch). */
export async function pageConnection({ host, on, sleep }) {
  await probeOutlookPage(host, on);
  const fetchImpl = pageFetch({ host, on, ...(sleep ? { sleep } : {}) });
  const me = await (await fetchImpl(`${GRAPH_ROOT}/me`, { method: "GET" })).json();
  const user = me?.emailAddress || me?.mailboxAddress || null;
  return {
    connection: {
      account: `page-${on}`,
      provider: "outlook-page",
      api: "graph",
      user,
      canSend: true,
      canManageRules: true,
      page: on,
      // The page holds the token; requests carry it there.
      async credentials() { return { accessToken: "page" }; },
      invalidate() {},
    },
    fetchImpl,
  };
}
