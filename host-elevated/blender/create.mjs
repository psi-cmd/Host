import fs from "node:fs/promises";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { processServices } from "#host/services.mjs";
import { HostError } from "#host/errors.mjs";
import { localGatewayOrigin, localTokenFile } from "#local-token";

const exec = promisify(execFile);
const PROFILE = "host-blender-py";
const ADDON = "host_blender";
const marker = "HOST_BLENDER_STATE:";
const sourceFile = new URL("./host_blender.py", import.meta.url);

async function findExe(exe) {
  exe ||= process.env.HOST_BLENDER_EXE?.trim() || undefined;
  const root = path.join(process.env.ProgramFiles || "C:/Program Files", "Blender Foundation");
  let cause;
  try {
    const candidates = exe ? [exe] : (await fs.readdir(root))
      .filter(x => /^Blender \d/.test(x))
      .sort((a,b) => b.localeCompare(a, undefined, {numeric:true}))
      .map(version => path.join(root, version, "blender.exe"));
    for (const candidate of candidates) {
      try {
        if ((await fs.stat(candidate)).isFile()) return candidate;
      } catch (error) { cause = error; }
    }
  } catch (error) {
    cause = error;
  }
  throw new HostError("BLENDER_EXE_MISSING",
    `No accessible Blender executable at ${exe || root}. Install Blender, set HOST_BLENDER_EXE in secrets.env, or load blender with {exe: absolutePath} (see docs/agent-setup/capabilities.md#blender).`,
    { cause, details: { path: exe || root } });
}

async function query(exe, script) {
  const {stdout} = await exec(exe, ["--background", "--python-exit-code", "1", "--python-expr", script],
    {timeout: 30000, windowsHide: true, maxBuffer: 1024 * 1024});
  const result = stdout.split(/\r?\n/).find(line => line.startsWith(marker));
  if (!result) throw new Error("Blender did not return add-on state: " + stdout.slice(-1000));
  return JSON.parse(result.slice(marker.length));
}

const stateScript = 'import bpy, addon_utils, json\nprint("' + marker + '" + json.dumps({"enabled": addon_utils.check("' + ADDON + '")[0], "directory": bpy.utils.user_resource("SCRIPTS", path="addons", create=True)}))';

export default ({host, background, cacheDir}, {exe} = {}) => {
  const currentHost = () => background?.host?.current?.() ?? host;
  const ready = () => currentHost().profiles.list().some(p => p.on === PROFILE && p.language === "python");
  const service = processServices.get("blender-local-launch", () => ({pending: null}));
  // The add-on reads the token file on each connection, so a rotation needs no reinstall.
  async function script() {
    return (await fs.readFile(sourceFile, "utf8"))
      .replace('HOST_URL = "http://127.0.0.1:10820"', "HOST_URL = " + JSON.stringify(localGatewayOrigin()))
      .replace('HOST_TOKEN_FILE = ""', "HOST_TOKEN_FILE = " + JSON.stringify(localTokenFile()));
  }
  async function waitReady(timeoutMs) {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      if (ready()) return PROFILE;
      await delay(200);
    }
    throw new Error("Blender launched but host-blender-py did not connect");
  }
  async function launch() {
    if (ready()) return PROFILE;
    const binary = await findExe(exe);
    const state = await query(binary, stateScript);
    if (ready()) return PROFILE;
    const args = [];
    if (!state.enabled) {
      await fs.mkdir(cacheDir, {recursive:true});
      const file = path.join(cacheDir, ADDON + ".py");
      await fs.writeFile(file, await script(), "utf8");
      args.push("--python", file);
    }
    const child = spawn(binary, args, {detached:true, stdio:"ignore"});
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    child.unref();
    return waitReady(30000);
  }
  return {
    async open() {
      if (ready()) return PROFILE;
      if (!service.pending) {
        service.pending = launch().finally(() => { service.pending = null; });
      }
      return service.pending;
    },
    async install() {
      const binary = await findExe(exe);
      const state = await query(binary, stateScript);
      if (!state.directory) throw new Error("Blender user add-on directory unavailable");
      await fs.mkdir(state.directory, {recursive:true});
      const file = path.join(state.directory, ADDON + ".py");
      await fs.writeFile(file, await script(), "utf8");
      const result = await query(binary, 'import bpy, addon_utils, json\naddon_utils.modules_refresh()\naddon_utils.enable("' + ADDON + '", default_set=True)\nassert addon_utils.check("' + ADDON + '")[0], "Host Blender add-on not enabled"\nbpy.ops.wm.save_userpref()\nprint("' + marker + '" + json.dumps({"enabled": True}))');
      return {profile:PROFILE, file, ...result};
    }
  };
};
