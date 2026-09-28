// Process-lifetime services. This is the one sanctioned process-global
// anchor: every other piece of state that must outlive a capability reload
// (or a duplicate module instance) is registered here under an explicit,
// greppable key instead of its own global symbol.
const REGISTRY_SLOT = Symbol.for("host.process-services.v1");

function registry() {
  let entries = globalThis[REGISTRY_SLOT];
  if (!(entries instanceof Map)) {
    entries = new Map();
    Object.defineProperty(globalThis, REGISTRY_SLOT, { value: entries, writable: false, configurable: false, enumerable: false });
  }
  return entries;
}

function get(key, create) {
  const entries = registry();
  const name = String(key);
  if (!entries.has(name)) entries.set(name, create());
  return entries.get(name);
}

export const processServices = Object.freeze({
  /** The service registered under `key`, created once with `create()`. */
  get,
  /** A process-lifetime Map registered under `key`. */
  map: (key) => get(key, () => new Map()),
  has: (key) => registry().has(String(key)),
  keys: () => [...registry().keys()],
});
