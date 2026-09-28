import { processServices } from "./services.mjs";

// Per-flow apply activity: how many applies are running, when the last one
// ran, and when mail was last claimed. The Host runtime records it; wake
// logic in capabilities reads it through readFlowApplyActivity.
const EMPTY = Object.freeze({ active: 0, lastApplyAt: 0, sequence: 0, lastMailClaimAt: 0, mailClaimSequence: 0 });

const ledger = () => processServices.map("host.flow-apply-activity");
const count = (value) => Math.max(0, Number(value) || 0);

function update(flowId, fallback, change) {
  const id = String(flowId);
  const previous = ledger().get(id) || fallback;
  const next = Object.freeze({
    active: count(previous.active),
    lastApplyAt: count(previous.lastApplyAt),
    sequence: count(previous.sequence),
    lastMailClaimAt: count(previous.lastMailClaimAt),
    mailClaimSequence: count(previous.mailClaimSequence),
    ...change(previous),
  });
  ledger().set(id, next);
  return next;
}

export function markFlowApplyStarted(flowId) {
  return update(flowId, EMPTY, (p) => ({ active: count(p.active) + 1, lastApplyAt: Date.now(), sequence: count(p.sequence) + 1 }));
}

export function markFlowApplyFinished(flowId) {
  return update(flowId, { ...EMPTY, active: 1 }, (p) => ({ active: Math.max(0, count(p.active) - 1), lastApplyAt: Date.now() }));
}

export function markFlowMailClaimed(flowId) {
  return update(flowId, EMPTY, (p) => ({ lastMailClaimAt: Date.now(), mailClaimSequence: count(p.mailClaimSequence) + 1 }));
}

export function readFlowApplyActivity(flowId) {
  const current = ledger().get(String(flowId));
  return current ? Object.freeze({ ...current }) : EMPTY;
}

export function hasFlowApplyActivity(flowId) {
  return ledger().has(String(flowId));
}

export function forgetFlowApplyActivity(flowId) {
  ledger().delete(String(flowId));
}
