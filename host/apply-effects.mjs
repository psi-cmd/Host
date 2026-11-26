import { applyDeadlineGate } from './apply-gate.mjs';

// Capability-specific work stays in the capability. The execution boundary only
// joins registered work and materializes deferred values before JSON projection.
const effects = new WeakMap();
const resolvers = new WeakMap();

export function registerApplyEffect(effect, flowId) {
  const store = applyDeadlineGate.getStore();
  if (!store?.applyGate?.active || (flowId && store.flowId !== flowId)) {
    throw Object.assign(new Error('Capability operation requires its active Host apply'), { code: 'HOST_APPLY_INACTIVE' });
  }
  let set = effects.get(store.applyGate);
  if (!set) effects.set(store.applyGate, set = new Set());
  set.add(effect);
  return store.applyGate;
}

export function registerApplyValue(value, resolve) { resolvers.set(value, resolve); }

export async function finishApplyEffects(value, gate) {
  for (const effect of effects.get(gate) || []) await effect.flush();
  const seen = new WeakMap();
  const visit = async (item) => {
    if (item === null || (typeof item !== 'object' && typeof item !== 'function')) return item;
    const resolver = resolvers.get(item);
    if (resolver) return visit(await resolver());
    if (seen.has(item)) return seen.get(item);
    // Only traverse data containers. Preserve class/capability identity for the
    // existing JSON projector (for example Playwright Page -> its public stub).
    // VM-created records have another realm's Object.prototype.
    const prototype = Object.getPrototypeOf(item);
    if (!Array.isArray(item) && prototype !== null &&
        (Object.getPrototypeOf(prototype) !== null ||
         Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value?.name !== 'Object')) return item;
    const result = Array.isArray(item) ? [] : {};
    seen.set(item, result);
    for (const key of Object.keys(item)) Object.defineProperty(result, key, { value: await visit(item[key]), enumerable: true, writable: true, configurable: true });
    return result;
  };
  return visit(value);
}

export function abortApplyEffects(gate, error) {
  for (const effect of effects.get(gate) || []) effect.abort?.(error);
}

// The factory's background.apply: a capability joins work to, and resolves
// values for, the current apply of its own flow without touching the gate.
// effect() returns an opaque per-apply key for the capability's own bookkeeping.
const applyKeys = new WeakMap();
export function createApplyBackground(flowId) {
  const current = () => {
    const store = applyDeadlineGate.getStore();
    return store?.applyGate?.active && store.flowId === flowId ? store.applyGate : null;
  };
  return Object.freeze({
    effect(effect) {
      const gate = registerApplyEffect(effect, flowId);
      let key = applyKeys.get(gate);
      if (!key) applyKeys.set(gate, key = Object.freeze({}));
      return key;
    },
    value(value, resolve) { registerApplyValue(value, resolve); return value; },
    console() { return current()?.sandbox?.console || null; },
  });
}
