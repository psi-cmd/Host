import fs from "node:fs";

const PROFILE_HELPER_NAME_RE = /^[a-z][a-z0-9._-]*$/;
const PROFILE_HELPER_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PROFILE_CACHE_ROOT = new URL("../.cache/profile/", import.meta.url);

function normalizeName(value, label) {
  const name = String(value ?? "").trim().toLowerCase();
  if (!PROFILE_HELPER_NAME_RE.test(name)) {
    throw new Error(`${label} must match ${PROFILE_HELPER_NAME_RE}; got ${JSON.stringify(value)}`);
  }
  return name;
}

function normalizeFile(value, fallback, label) {
  const name = String(value ?? fallback).trim();
  if (!PROFILE_HELPER_FILE_RE.test(name)) {
    throw new Error(`${label} must be a single cache filename; got ${JSON.stringify(value)}`);
  }
  return name;
}

function helperNameFromProfile(profileName) {
  const on = normalizeName(profileName, "profile name");
  return on.split("-", 1)[0];
}

function helperUrls(helper, options = {}) {
  const helperName = normalizeName(helper, "helper name");
  const entry = normalizeFile(options.entry, "helper.js", "helper entry");
  const state = normalizeFile(options.state, "state.json", "helper state");
  const dir = new URL(`${helperName}/`, PROFILE_CACHE_ROOT);
  return {
    helper: helperName,
    dir,
    entry,
    state,
    entryUrl: new URL(entry, dir),
    stateUrl: new URL(state, dir),
  };
}

function readJson(url) {
  try {
    return JSON.parse(fs.readFileSync(url, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return {};
    throw new Error(`failed to read profile helper state ${url}: ${error.message}`);
  }
}

function writeJsonAtomic(url, value) {
  fs.mkdirSync(new URL("./", url), { recursive: true });
  const temp = new URL(`.${Date.now()}-${process.pid}-state.tmp`, new URL("./", url));
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(temp, url);
}

function sourceForInjection(source, context) {
  return `(async () => {
  const __hostProfileHelperFactory = (
${source}
  );
  if (typeof __hostProfileHelperFactory !== "function") {
    throw new Error("cached profile helper entry must evaluate to a function");
  }
  return await __hostProfileHelperFactory(${JSON.stringify(context)});
})()`;
}

export function profileHelperCacheInfo(profileName, options = {}) {
  const on = normalizeName(profileName, "profile name");
  const helper = options.helper == null ? helperNameFromProfile(on) : normalizeName(options.helper, "helper name");
  const urls = helperUrls(helper, options);
  return {
    on,
    helper,
    cacheDir: `.cache/profile/${helper}`,
    entry: urls.entry,
    state: urls.state,
  };
}

export function cachedProfileHelperExists(profileName, options = {}) {
  const info = profileHelperCacheInfo(profileName, options);
  const urls = helperUrls(info.helper, options);
  return fs.existsSync(urls.entryUrl);
}

function boundedJson(value, maxChars = 3000) {
  let text;
  try { text = JSON.stringify(value, null, 2); }
  catch { text = String(value); }
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}
... ${text.length - maxChars} chars omitted`;
}

export function profileHelperRepairError(profileName, options = {}, cause = null) {
  const info = profileHelperCacheInfo(profileName, options);
  const urls = helperUrls(info.helper, options);
  const state = readJson(urls.stateUrl);
  const reason = cause?.message || String(cause || "unknown helper failure");
  const error = new Error(
    `Automatic profile helper injection failed for ${JSON.stringify(info.on)}: ${reason}
`
    + `Use the previous helper implementation as the repair starting point: ${info.cacheDir}/${info.entry}. `
    + `Its previous resolver/cache state is ${info.cacheDir}/${info.state}.
`
    + `Previous state (bounded): ${boundedJson(state)}
`
    + `Repair the cached helper rather than rediscovering the integration from scratch, then retry the profile command `
    + `or explicitly run host.profiles.inject(${JSON.stringify(info.on)}).`,
  );
  error.name = "ProfileHelperInjectionError";
  error.code = "ERR_PROFILE_HELPER_AUTO_INJECT";
  error.hint = `Inspect ${info.cacheDir}/${info.entry} and ${info.cacheDir}/${info.state}; preserve working locator knowledge, update the failing locator/validator, then retry.`;
  error.helper = info.helper;
  error.cacheDir = info.cacheDir;
  error.entry = info.entry;
  error.state = info.state;
  if (cause) error.cause = cause;
  return error;
}

export async function injectCachedProfileHelper(profileName, options = {}, execute) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("profile inject options must be an object");
  }
  if (typeof execute !== "function") throw new TypeError("profile inject requires an execute callback");
  const info = profileHelperCacheInfo(profileName, options);
  const urls = helperUrls(info.helper, options);
  fs.mkdirSync(urls.dir, { recursive: true });

  if (options.source != null) {
    const source = String(options.source);
    if (!source.trim()) throw new Error("profile helper source must be non-empty");
    fs.writeFileSync(urls.entryUrl, source.endsWith("\n") ? source : `${source}\n`, "utf8");
  }

  let source;
  try {
    source = fs.readFileSync(urls.entryUrl, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new Error(`profile helper ${JSON.stringify(info.helper)} is not cached at ${info.cacheDir}/${info.entry}`);
    }
    throw error;
  }

  const cache = readJson(urls.stateUrl);
  const result = await execute(sourceForInjection(source, {
    cache,
    helper: info.helper,
    profile: info.on,
  }));
  const status = Number(result?.status ?? result?.exitCode ?? (result?.error ? 1 : 0));
  if (result?.error || (Number.isFinite(status) && status !== 0)) {
    const message = result?.error?.message || result?.stderr || `profile helper injection failed with status ${status}`;
    throw new Error(message);
  }

  const payload = result?.value;
  let stateUpdated = false;
  if (payload && typeof payload === "object" && !Array.isArray(payload)
      && Object.prototype.hasOwnProperty.call(payload, "cache")) {
    writeJsonAtomic(urls.stateUrl, payload.cache ?? {});
    stateUpdated = true;
  }

  return {
    ...info,
    source: options.source == null ? "cached" : "updated",
    stateUpdated,
    value: payload && typeof payload === "object" && !Array.isArray(payload)
      && Object.prototype.hasOwnProperty.call(payload, "value")
      ? payload.value
      : payload,
  };
}
