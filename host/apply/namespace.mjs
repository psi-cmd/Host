import { HostError } from "../errors.mjs";
import { applyDeadlineGate } from "./gate.mjs";

// Only live claims are indexed. The keys and direct aliases survive across
// different namespace proxies for the same flow, but never across flows.
const flows = new Map();
const held = new WeakMap();
const reserved = new Set(["console", "workspace", "mcp"]);
const reference = (value) => value !== null && (typeof value === "object" || typeof value === "function");

function current(flowId) {
  const gate = applyDeadlineGate.getStore()?.applyGate;
  const owner = gate?.execution;
  if (!owner) return null;
  owner.signal?.throwIfAborted();
  if (gate.active === false || owner.flowId !== flowId)
    throw new HostError("HOST_APPLY_INACTIVE", "Namespace access requires an active execution of its flow.");
  return owner;
}

function claim(owner, key, exclusive, value) {
  const { flowId } = owner;
  let flow = flows.get(flowId);
  if (!flow) {
    flow = { keys: new Map(), aliases: new Map() };
    flows.set(flowId, flow);
  }
  const lock = flow.keys.get(key);
  const identity = reference(value);
  const alias = identity && flow.aliases.get(value);
  if ((alias && alias !== owner) || (lock && (exclusive || lock.exclusive) &&
      (lock.owners.size > 1 || !lock.owners.has(owner)))) {
    const blockers = new Set(lock?.owners);
    if (alias) blockers.add(alias);
    blockers.delete(owner);
    const ids = [...blockers].map((execution) => execution.id);
    throw new HostError("HOST_NS_BUSY", `host.ns.${String(key)} is in use by ${ids.join(", ")}.`, {
      flowId, details: { key: String(key), blockers: ids },
    });
  }

  let claims = held.get(owner);
  if (!claims) {
    claims = { keys: new Set(), aliases: new Set() };
    held.set(owner, claims);
  }
  if (lock) {
    lock.owners.add(owner);
    lock.exclusive ||= exclusive;
  } else {
    flow.keys.set(key, { owners: new Set([owner]), exclusive });
  }
  claims.keys.add(key);
  if (identity) {
    flow.aliases.set(value, owner);
    claims.aliases.add(value);
  }
}

export function occupiedKeys(owner) {
  return Array.from(held.get(owner)?.keys ?? [], String);
}

export function releaseNamespace(owner) {
  const claims = held.get(owner);
  if (!claims) return;
  const flow = flows.get(owner.flowId);
  for (const key of claims.keys) {
    const lock = flow.keys.get(key);
    lock.owners.delete(owner);
    if (!lock.owners.size) flow.keys.delete(key);
  }
  for (const value of claims.aliases) flow.aliases.delete(value);
  held.delete(owner);
  if (!flow.keys.size) flows.delete(owner.flowId);
}

// Always obtain the caller from async context. An earlier edit can retain a
// proxy, so capturing the execution that created it would let callers bypass
// claims or charge work to an execution that has already settled.
export function wrapNamespace(namespace, flowId) {
  function caller(key) {
    const owner = current(flowId);
    return reserved.has(key) ? null : owner;
  }
  function read(owner, key, descriptor) {
    const value = descriptor?.value;
    claim(owner, key, reference(value) || Boolean(descriptor?.get || descriptor?.set), value);
  }
  return new Proxy(namespace, {
    get(target, key, receiver) {
      const owner = caller(key);
      if (!owner) return Reflect.get(target, key, receiver);
      const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
      read(owner, key, descriptor);
      const value = Reflect.get(target, key, receiver);
      if (value !== descriptor?.value && reference(value)) claim(owner, key, true, value);
      return value;
    },
    has(target, key) {
      const owner = caller(key);
      if (owner) claim(owner, key, false);
      return Reflect.has(target, key);
    },
    getOwnPropertyDescriptor(target, key) {
      const owner = caller(key);
      const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
      if (owner) read(owner, key, descriptor);
      return descriptor;
    },
    set(target, key, value, receiver) {
      const owner = caller(key);
      if (owner) claim(owner, key, true, value);
      return Reflect.set(target, key, value, receiver);
    },
    deleteProperty(target, key) {
      const owner = caller(key);
      if (owner) claim(owner, key, true);
      return Reflect.deleteProperty(target, key);
    },
    defineProperty(target, key, descriptor) {
      const owner = caller(key);
      if (owner) claim(owner, key, true, descriptor.value);
      return Reflect.defineProperty(target, key, descriptor);
    },
  });
}
