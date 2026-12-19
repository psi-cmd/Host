// Token lifetimes are written as a positive count of minutes, hours or days
// (30m, 1h, 30d), or as never (also 0). never returns null.
const UNIT_SECONDS = { m: 60, h: 3600, d: 86400 };

export function parseLifetime(value, { name = "lifetime", fallback, maxSeconds = Infinity } = {}) {
  const raw = String(value ?? "").trim().toLowerCase() || String(fallback ?? "").toLowerCase();
  if (raw === "never" || raw === "0") return null;
  const match = /^([1-9]\d*)([mhd])$/.exec(raw);
  const seconds = match && Number(match[1]) * UNIT_SECONDS[match[2]];
  if (!seconds || seconds > maxSeconds) {
    const limit = Number.isFinite(maxSeconds) ? ` up to ${Math.floor(maxSeconds / 86400)}d` : "";
    throw new Error(`${name} must be a duration such as 30m, 1h or 30d${limit}, or never; got "${value ?? ""}".`);
  }
  return seconds;
}
