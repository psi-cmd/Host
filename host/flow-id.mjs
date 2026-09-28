// Host flow ids name a namespace/trajectory and appear in cache paths, mail
// envelopes and task provenance, so every store validates them identically.
export const FLOW_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const FLOW_ID_RULE = "1-64 letters, digits, dot, underscore, or hyphen";

export function isValidFlowId(value) {
  return FLOW_ID_RE.test(String(value ?? ""));
}
