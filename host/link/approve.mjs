#!/usr/bin/env node
// npm run host:approve [code] — approve a HostLink pairing code shown on a
// remote, or list the connections waiting. It asks the running gateway on this
// machine, with the local token that only this account can read.
//   npm run host:approve              list waiting connections and paired devices
//   npm run host:approve -- K7P4QX    approve the code shown on the remote
//   npm run host:approve -- --forget lab-pc   drop a device key
import { loadLocalSecrets } from "../../shared/load-secrets.mjs";
import { localGatewayOrigin, localTokenFile, readLocalToken } from "../../shared/local-token.mjs";

loadLocalSecrets();
const origin = localGatewayOrigin();
const base = `${origin}/host-link/admin/`;

async function call(route, body) {
  const token = readLocalToken(localTokenFile());
  if (!token) throw new Error(`No local token at ${localTokenFile()}; start the gateway once to create it.`);
  const headers = { authorization: `Bearer ${token}` };
  if (body) headers["content-type"] = "application/json";
  let response;
  try {
    response = await fetch(base + route, body ? { method: "POST", headers, body: JSON.stringify(body) } : { headers });
  } catch (error) {
    throw new Error(`No gateway answered at ${origin} (set PORT or HOST if it listens elsewhere): ${error.message}`);
  }
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(value.error || `HostLink answered HTTP ${response.status}`);
  return value;
}

const args = process.argv.slice(2).filter((arg) => arg !== "--");
try {
  if (args[0] === "--forget") {
    if (!args[1]) throw new Error("usage: npm run host:approve -- --forget <profile>");
    const { forgotten } = await call("forget", { name: args[1] });
    console.log(forgotten ? `Forgot the device key of ${args[1]}; it pairs again on its next connection.` : `${args[1]} has no device key.`);
  } else if (args[0]) {
    const { name } = await call("approve", { code: args[0] });
    console.log(`Approved ${name}.`);
  } else {
    const { mode, pending, devices } = await call("pairing");
    console.log(`HostLink authentication: ${mode}`);
    console.log(pending.length ? "Waiting for approval:" : "No connection is waiting for approval.");
    for (const entry of pending) console.log(`  ${entry.name}${entry.remote ? ` from ${entry.remote}` : ""}, waiting ${entry.waitingSec}s`);
    if (devices.length) console.log(`Paired devices: ${devices.map((entry) => entry.name).join(", ")}`);
    if (pending.length) console.log("Approve with: npm run host:approve -- <code shown on the remote>");
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
