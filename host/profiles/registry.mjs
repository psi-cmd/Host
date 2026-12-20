import { HostError } from "../errors.mjs";
import { listHostEnvironments, listUnavailableHostEnvironments, localProfileName } from "../environments.mjs";
import { adapterProfileDriver } from "./adapter.mjs";
import { hostLinkProfileDriver, hostLinkProfileNames, listConnectedProfiles } from "./host-link.mjs";
import { localProfileDriver, localProfileInfo } from "./local.mjs";
import { listRemoteHostProfiles, remoteHostProfileDriver } from "./remote.mjs";

// Every profile name resolves to a driver, and the kernel dispatches only on
// what the driver declares:
//   { on, info, capabilities, rawBangOnly, rawBangHint, consoleScope,
//     bind(bag) -> target, run(target, line, opts, id), open(id, target),
//     files(context) -> fileOps | null, inject?(options) }
// `info` is the public host.profiles.list()/get() row. `capabilities` is what
// the kernel may use, which can exceed the public list (windows-pwsh-admin
// lists only "console"; its internal "workspace" just sets the console's
// starting directory).
// Resolution keeps its historical precedence: flow-local, HostLink, built-in.
// Registration rejects colliding names, so the order only matters for a
// built-in that was unavailable when a same-named profile was registered.
// `flowProfiles` is the calling flow's Map of registered adapter profiles.

export function profileOnOf(opts) {
  const bag = opts && typeof opts === "object" && !Array.isArray(opts) ? opts : {};
  return String(bag.on ?? "").trim().toLowerCase();
}

/** The flow-local or HostLink driver for a name, or null for built-in/unknown names. */
export function registeredProfileDriver(on, flowProfiles = null) {
  const flowLocal = flowProfiles?.get?.(on);
  if (flowLocal) return adapterProfileDriver(flowLocal);
  return hostLinkProfileDriver(on);
}

export function lookupProfileDriver(on, flowProfiles = null) {
  return registeredProfileDriver(on, flowProfiles) || remoteHostProfileDriver(on) || localProfileDriver(on);
}

export function capabilityMissing(on, capability) {
  return new HostError("PROFILE_CAPABILITY_MISSING", `profile ${JSON.stringify(on)} does not provide ${capability}`, {
    details: { on, capability },
  });
}

/**
 * Resolve `{ on, ... }` to its driver and the target bound for this call. An
 * unknown name's error also lists the HostLink and flow-local profiles live now.
 */
export function resolveProfile(opts = {}, flowProfiles = null) {
  const bag = opts && typeof opts === "object" && !Array.isArray(opts) ? opts : {};
  try {
    const driver = lookupProfileDriver(profileOnOf(bag), flowProfiles);
    return { driver, target: driver.bind(bag) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/is not an environment|unknown environment/.test(message)) throw error;
    const live = [...new Set([...(flowProfiles?.keys?.() ?? []), ...hostLinkProfileNames()])].sort();
    throw new Error(
      `${message}. Connected HostLink and flow-local profiles right now: ${live.length ? live.join(", ") : "none"}; a HostLink machine appears only while its client is connected (check host.profiles.list()).`,
    );
  }
}

/**
 * host.profiles.list() rows: built-ins, HostLink machines, then this flow's
 * profiles; built-ins this machine lacks come last with available: false.
 */
export function listProfileInfos(flowProfiles = null) {
  // Built-ins first (available, then those this machine cannot provide), then
  // HostLink, remote Hosts and flow-local profiles.
  return [
    ...listHostEnvironments().map(localProfileInfo),
    ...listUnavailableHostEnvironments().map((item) => ({ ...item, dynamic: false, capabilities: [] })),
    ...listConnectedProfiles(),
    ...listRemoteHostProfiles(),
    ...[...(flowProfiles?.values?.() ?? [])].map((profile) => adapterProfileDriver(profile).info),
  ];
}

/** host.profiles.get(name): the row for one name, or null. */
export function profileInfo(name, flowProfiles = null) {
  const on = String(name ?? "").trim().toLowerCase();
  const registered = registeredProfileDriver(on, flowProfiles);
  if (registered) return registered.info;
  const remote = remoteHostProfileDriver(on);
  if (remote) return remote.info;
  const local = localProfileName(on);
  const builtin = listHostEnvironments().find((item) => item.on === local);
  if (builtin) return localProfileInfo(builtin);
  // A built-in this machine cannot provide answers with the same row list() shows.
  const unavailable = listUnavailableHostEnvironments().find((item) => item.on === local);
  return unavailable ? { ...unavailable, dynamic: false, capabilities: [] } : null;
}

/** A flow-local profile may not replace a built-in or shadow a HostLink profile. */
export function assertFlowProfileNameFree(on) {
  if (listHostEnvironments().some((item) => item.on === localProfileName(on))) {
    throw new Error(`profile ${JSON.stringify(on)} is built in and cannot be replaced`);
  }
  if (hostLinkProfileDriver(on)) {
    throw new Error(`profile ${JSON.stringify(on)} is connected through HostLink and cannot be shadowed by a flow-local profile`);
  }
  if (remoteHostProfileDriver(on)) {
    throw new Error(`profile ${JSON.stringify(on)} is a remote Host and cannot be shadowed by a flow-local profile`);
  }
}
