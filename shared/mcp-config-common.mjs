import path from "node:path";

// Validation shared by the gateway's gateway_mcp.json mounts and Host's
// host_mcp.json servers, so both config files accept and reject the same
// command, environment and interpolation forms.

const WIN_STDIO_COMMANDS = {
  npx: "npx.cmd",
  npm: "npm.cmd",
  pnpm: "pnpm.cmd",
  yarn: "yarn.cmd",
};

/** Map package-manager shims to their Windows .cmd launchers. */
export function resolveStdioCommand(command, platform = process.platform) {
  if (platform !== "win32") return command;
  return WIN_STDIO_COMMANDS[command] ?? command;
}

/** Expand ${NAME} from the environment; a missing or empty variable is an error. */
export function interpolateEnvValue(value, label) {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name) => {
    const fromEnv = process.env[name];
    if (fromEnv == null || fromEnv === "") {
      throw new Error(`${label} references missing environment variable ${name}.`);
    }
    return fromEnv;
  });
}

export function assertNonEmptyString(value, label) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return value.trim();
}

/** Validate an object of string values, interpolating ${NAME} unless disabled. */
export function validateStringMap(value, label, { interpolate = true } = {}) {
  if (value == null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object of string values.`);
  }
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!key.trim()) throw new Error(`${label} keys must be non-empty strings.`);
    if (typeof entry !== "string") throw new Error(`${label}.${key} must be a string.`);
    out[key] = interpolate ? interpolateEnvValue(entry, `${label}.${key}`) : entry;
  }
  return out;
}

/** Validate { command, args, env, cwd } for a stdio MCP server; cwd resolves against configDir. */
export function parseStdioCommandSpec(spec, label, configDir) {
  const command = assertNonEmptyString(spec.command, `${label}.command`);
  let args = [];
  if (spec.args != null) {
    if (!Array.isArray(spec.args)) throw new Error(`${label}.args must be an array of strings.`);
    args = spec.args.map((arg, index) => assertNonEmptyString(String(arg), `${label}.args[${index}]`));
  }
  const env = validateStringMap(spec.env, `${label}.env`);
  let cwd = "";
  if (spec.cwd != null && spec.cwd !== "") {
    cwd = path.resolve(configDir, assertNonEmptyString(spec.cwd, `${label}.cwd`));
  }
  return { command, args, env, cwd };
}
