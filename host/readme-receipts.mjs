const readmeReceipts = new Map();

function receiptKey(flowId) {
  return String(flowId || "").trim();
}

export function getReadmeReceipt(flowId) {
  const key = receiptKey(flowId);
  return key ? readmeReceipts.get(key) || null : null;
}

export function setReadmeReceipt(flowId, manualSha256) {
  const key = receiptKey(flowId);
  const hash = String(manualSha256 || "").trim();
  if (!key || !hash) throw new Error("README receipt requires flow id and manual hash.");
  readmeReceipts.set(key, hash);
  return hash;
}

export function invalidateReadmeReceipt(flowId) {
  const key = receiptKey(flowId);
  const receiptManualSha256 = key ? readmeReceipts.get(key) || null : null;
  const invalidated = key ? readmeReceipts.delete(key) : false;
  return Object.freeze({ invalidated, receiptManualSha256 });
}

export function restoreReadmeReceipt(flowId, receiptManualSha256 = null) {
  const key = receiptKey(flowId);
  if (!key) throw new Error("README receipt restore requires flow id.");
  const hash = receiptManualSha256 == null ? null : String(receiptManualSha256).trim() || null;
  if (hash) readmeReceipts.set(key, hash);
  else readmeReceipts.delete(key);
  return Object.freeze({ restored: true, receiptManualSha256: hash });
}
