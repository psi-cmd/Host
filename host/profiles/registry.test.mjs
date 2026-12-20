import assert from "node:assert/strict";
import test from "node:test";
import { listHostEnvironments } from "../environments.mjs";
import { normalizeDynamicProfile } from "./adapter.mjs";
import { attachConnectedProfile, detachConnectedProfile } from "./host-link.mjs";
import {
  assertFlowProfileNameFree,
  capabilityMissing,
  listProfileInfos,
  lookupProfileDriver,
  profileInfo,
  resolveProfile,
} from "./registry.mjs";

const execute = async (command) => ({ stdout: command });

test("names resolve flow-local, then HostLink, then built-in", () => {
  const flow = new Map([["rg-flow", normalizeDynamicProfile("rg-flow", { execute })]]);
  attachConnectedProfile("rg-link", { execute }, { connectionId: "rg" });
  try {
    assert.equal(lookupProfileDriver("rg-flow", flow).info.dynamic, true);
    assert.equal(lookupProfileDriver("rg-link", flow).info.connected, true);
    assert.equal(lookupProfileDriver("windows-bash", flow).consoleScope, "call");
    assert.equal(lookupProfileDriver("windows-pwsh-admin", flow).rawBangOnly, true);
  } finally {
    detachConnectedProfile("rg-link", "rg");
  }
});

test("an unknown name lists the live HostLink and flow-local profiles", () => {
  const flow = new Map([["rg-flow", normalizeDynamicProfile("rg-flow", { execute })]]);
  assert.throws(
    () => resolveProfile({ on: "rg-nope" }, flow),
    /on "rg-nope" is not an environment\..*Connected HostLink and flow-local profiles right now: [^;]*rg-flow/s,
  );
  assert.throws(() => resolveProfile({ on: "rg-flow", user: "x" }, flow), /^Error: profile "rg-flow" locks user/);
});

test("listing and lookup rows come from the drivers", () => {
  const flow = new Map([["rg-flow", normalizeDynamicProfile("rg-flow", { execute, description: "d" })]]);
  const rows = listProfileInfos(flow);
  assert.deepEqual(rows.slice(0, listHostEnvironments().length).map((row) => row.on), listHostEnvironments().map((row) => row.on));
  assert.deepEqual(rows.at(-1), { on: "rg-flow", dynamic: true, description: "d", capabilities: ["run", "console"] });
  assert.deepEqual(profileInfo("RG-FLOW ", flow), rows.at(-1));
  assert.equal(profileInfo("rg-nope", flow), null);
});

test("flow-local names may not replace built-ins or shadow HostLink", () => {
  const builtin = listHostEnvironments()[0]?.on;
  if (builtin) assert.throws(() => assertFlowProfileNameFree(builtin), /is built in and cannot be replaced/);
  attachConnectedProfile("rg-link2", { execute }, { connectionId: "rg2" });
  try {
    assert.throws(() => assertFlowProfileNameFree("rg-link2"), /cannot be shadowed by a flow-local profile/);
  } finally {
    detachConnectedProfile("rg-link2", "rg2");
  }
  assertFlowProfileNameFree("rg-free");
});

test("a missing capability is a coded HostError", () => {
  const error = capabilityMissing("p", "console");
  assert.equal(error.name, "HostError");
  assert.equal(error.code, "PROFILE_CAPABILITY_MISSING");
  assert.equal(error.message, 'profile "p" does not provide console');
  assert.deepEqual(error.details, { on: "p", capability: "console" });
});
