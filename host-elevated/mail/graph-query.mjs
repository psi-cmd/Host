// Translates the capability's search query (already validated by
// normalize.searchQuery) into Microsoft Graph message queries. Subject, body
// and full-text words go to KQL $search; flags and dates go to OData $filter.
// Graph cannot combine $search with $filter, so with words the flag/date
// conditions are applied to the returned messages instead (`predicate`).
// Address keys (from/to/cc/bcc) are always matched here, as substrings of the
// address or display name: KQL matches address fragments such as a domain
// only for part of the mailbox (measured: from:linkedin.com found 275 of 374).
import { HostError } from "../../host/errors.mjs";

const TEXT_FIELDS = { subject: "subject", body: "body" };
const ADDRESS_FIELDS = { from: (m) => [m.from], to: (m) => m.toRecipients, cc: (m) => m.ccRecipients, bcc: (m) => m.bccRecipients };
const BASE_FIELDS = "receivedDateTime,sentDateTime,isRead,isDraft,flag,conversationId";
const ADDRESS_SELECT = { from: "from", to: "toRecipients", cc: "ccRecipients", bcc: "bccRecipients" };
/**
 * Message fields the predicate of `query` reads; scans must $select them.
 * Recipient lists are selected only when matched: they make pages slow
 * (measured: 1000 messages with every list took 7 s).
 */
export function predicateFields(query = {}) {
  return [BASE_FIELDS, ...Object.keys(ADDRESS_SELECT).filter((key) => query[key]).map((key) => ADDRESS_SELECT[key])].join(",");
}
const SUPPORTED = new Set([
  ...Object.keys(TEXT_FIELDS), ...Object.keys(ADDRESS_FIELDS), "text", "all", "seen", "flagged", "draft",
  "since", "before", "on", "sentSince", "sentBefore", "sentOn", "threadId",
]);
const DAY_MS = 86_400_000;

function startOfDay(date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

// KQL terms for one field. Each word becomes its own term (AND), which avoids
// nesting quotes inside the quoted $search value.
function terms(field, value) {
  return value.replace(/["\\]/g, " ").split(/\s+/).filter(Boolean).map((word) => (field ? `${field}:${word}` : word));
}

export function graphQuery(query) {
  const unsupported = Object.keys(query).filter((key) => !SUPPORTED.has(key));
  if (unsupported.length)
    throw new HostError("MAIL_QUERY_UNSUPPORTED", `Outlook (Microsoft Graph) accounts do not support query.${unsupported.join(", query.")}.`, {
      details: { unsupported },
    });
  const kql = [];
  for (const [key, field] of Object.entries(TEXT_FIELDS)) if (query[key]) kql.push(...terms(field, query[key]));
  if (query.text) kql.push(...terms(null, query.text));

  const ranges = { received: [null, null], sent: [null, null] };
  const lower = (pair, date) => { pair[0] = pair[0] && pair[0] > date ? pair[0] : date; };
  const upper = (pair, date) => { pair[1] = pair[1] && pair[1] < date ? pair[1] : date; };
  if (query.since) lower(ranges.received, startOfDay(query.since));
  if (query.before) upper(ranges.received, startOfDay(query.before));
  if (query.on) { lower(ranges.received, startOfDay(query.on)); upper(ranges.received, new Date(startOfDay(query.on).getTime() + DAY_MS)); }
  if (query.sentSince) lower(ranges.sent, startOfDay(query.sentSince));
  if (query.sentBefore) upper(ranges.sent, startOfDay(query.sentBefore));
  if (query.sentOn) { lower(ranges.sent, startOfDay(query.sentOn)); upper(ranges.sent, new Date(startOfDay(query.sentOn).getTime() + DAY_MS)); }

  const clauses = [`receivedDateTime ge ${(ranges.received[0] || new Date(0)).toISOString()}`];
  if (ranges.received[1]) clauses.push(`receivedDateTime lt ${ranges.received[1].toISOString()}`);
  if (ranges.sent[0]) clauses.push(`sentDateTime ge ${ranges.sent[0].toISOString()}`);
  if (ranges.sent[1]) clauses.push(`sentDateTime lt ${ranges.sent[1].toISOString()}`);
  if (query.seen !== undefined) clauses.push(`isRead eq ${query.seen}`);
  if (query.flagged !== undefined) clauses.push(`flag/flagStatus ${query.flagged ? "eq" : "ne"} 'flagged'`);
  if (query.draft !== undefined) clauses.push(`isDraft eq ${query.draft}`);
  if (query.threadId) clauses.push(`conversationId eq '${query.threadId.replace(/'/g, "''")}'`);

  const inRange = (value, [from, to]) => {
    const time = Date.parse(value);
    return (!from || time >= from.getTime()) && (!to || time < to.getTime());
  };
  const addressKeys = Object.keys(ADDRESS_FIELDS).filter((key) => query[key]);
  const matchesAddress = (message, key) => {
    const needle = query[key].toLowerCase();
    return (ADDRESS_FIELDS[key](message) || []).some((r) =>
      String(r?.emailAddress?.address || "").toLowerCase().includes(needle) || String(r?.emailAddress?.name || "").toLowerCase().includes(needle));
  };
  const predicate = (message) =>
    addressKeys.every((key) => matchesAddress(message, key)) &&
    inRange(message.receivedDateTime, ranges.received) &&
    (!ranges.sent[0] && !ranges.sent[1] || inRange(message.sentDateTime, ranges.sent)) &&
    (query.seen === undefined || Boolean(message.isRead) === query.seen) &&
    (query.flagged === undefined || (message.flag?.flagStatus === "flagged") === query.flagged) &&
    (query.draft === undefined || Boolean(message.isDraft) === query.draft) &&
    (!query.threadId || message.conversationId === query.threadId);

  // exact: the server applies every condition, so its counts are the answer.
  return kql.length
    ? { search: `"${kql.join(" ")}"`, filter: null, predicate, exact: false }
    : { search: null, filter: clauses.join(" and "), predicate, exact: !addressKeys.length };
}
