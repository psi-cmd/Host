// Shared quoting/encoding helpers for shell source that Host generates.
// Keep every POSIX-shell and PowerShell literal built by Host on these
// functions so an escaping fix lands in exactly one place.

/** Quote a value as one POSIX sh/bash single-quoted word. */
export function shSingleQuote(value) {
  return `'${String(value).replaceAll("'", "'\"'\"'")}'`;
}

/** Quote a value as one PowerShell single-quoted (verbatim) string. */
export function psSingleQuote(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

/** Encode PowerShell source for `-EncodedCommand` (UTF-16LE, base64). */
export function encodePowerShellCommand(script) {
  return Buffer.from(String(script), "utf16le").toString("base64");
}
