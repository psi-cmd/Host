import crypto from "node:crypto";

// Primitives shared by every HostLink endpoint kind (message shells,
// WebSocket execution worlds and HTTP-poll execution worlds).

export function newConnectionId() {
  return `hl${crypto.randomBytes(8).toString("hex")}`;
}

export function rejectAllPending(pending, error) {
  for (const item of pending.values()) {
    clearTimeout(item.timer);
    item.reject(error);
  }
  pending.clear();
}

// Resolve the pending execute request answered by a remote `result` message.
export function settlePendingResult(pending, message) {
  if (message?.type !== "result" || message.id == null) return false;
  const key = String(message.id);
  const item = pending.get(key);
  if (!item) return false;
  pending.delete(key);
  clearTimeout(item.timer);
  item.resolve({
    status: Number(message.status ?? (message.error ? 1 : 0)),
    stdout: String(message.stdout ?? ""),
    stderr: String(message.stderr ?? ""),
    ...(Object.prototype.hasOwnProperty.call(message, "value") ? { value: message.value } : {}),
    ...(message.error ? { error: message.error } : {}),
  });
  return true;
}
