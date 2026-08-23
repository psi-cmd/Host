import fs from "node:fs";
import { fileURLToPath } from "node:url";

export const DEFAULT_SECRETS_FILE = fileURLToPath(new URL("./secrets.env", import.meta.url));

function unquote(value) {
  const text = String(value ?? "");
  if (text.length >= 2) {
    const start = text[0];
    const end = text[text.length - 1];
    if (start === '"' && end === '"') {
      return text.slice(1, -1).replace(/\\(["\\$`])/g, "$1");
    }
    if (start === "'" && end === "'") return text.slice(1, -1);
  }
  return text;
}

export function parseSecretsEnv(text) {
  const out = {};
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!match) continue;
    out[match[1]] = unquote(match[2].trim());
  }
  return out;
}

export function applySecretsToEnv(vars, env = process.env) {
  const applied = [];
  for (const [key, value] of Object.entries(vars)) {
    const current = env[key];
    if (current != null && String(current).trim() !== "") continue;
    env[key] = value;
    applied.push(key);
  }
  return applied;
}

export function readLocalSecrets({ file, env = process.env } = {}) {
  const target = file || env.HOST_SECRETS_FILE || DEFAULT_SECRETS_FILE;
  if (!target || !fs.existsSync(target)) {
    return { file: target, loaded: false, keys: [], secrets: Object.freeze({}) };
  }
  const secrets = Object.freeze(parseSecretsEnv(fs.readFileSync(target, "utf8")));
  return { file: target, loaded: true, keys: Object.keys(secrets), secrets };
}

export function loadLocalSecrets({ file, env = process.env } = {}) {
  const snapshot = readLocalSecrets({ file, env });
  if (!snapshot.loaded) return { file: snapshot.file, loaded: false, keys: [] };
  applySecretsToEnv(snapshot.secrets, env);
  return { file: snapshot.file, loaded: true, keys: snapshot.keys };
}
