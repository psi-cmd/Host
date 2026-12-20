import { errorCodeOf, GENERIC_ERROR_CODE } from "../errors.mjs";

const BANG_ESCAPING_HINT =
  "This failure looks like JavaScript/string escaping around an embedded shell command. " +
  "Prefer a first-column raw bang cell (`! <profile> run|console ...` ... `! <EOF>`) so the shell payload is not JavaScript-escaped.";

const BANG_PATCH_ESCAPING_HINT =
  "This failure looks like JavaScript/string escaping around an embedded V4A patch. " +
  "Prefer a first-column raw bang patch cell (`! <profile> patch` ... `! <EOF>`) so the complete patch body is not JavaScript-escaped.";

const BANG_PATCH_HUNK_HINT =
  "This V4A hunk/context mismatch may be genuine context drift, but an inline patch embedded in JavaScript can also be changed by string/template escaping. " +
  "Inspect the exact patch payload; if escaping is plausible, retry with a first-column raw bang patch cell (`! <profile> patch` ... `! <EOF>`) before treating it as a real hunk mismatch.";

const BANG_WRITE_ESCAPING_HINT =
  "This failure looks like JavaScript/string escaping around a path or inline file body passed to host.write. " +
  "Prefer a first-column raw bang write cell (`! <profile> write <path>` ... `! <EOF>`) so the path and file body are not JavaScript-escaped.";

const BANG_PROTOCOL_HINT =
  "This is a raw bang protocol/framing error, not a payload execution failure. " +
  "Fix the bang header/framing named by the error and retry; preserve the payload unchanged when possible. " +
  "Raw bang cells start at column one and require an EOF with the same number of exclamation marks as the header.";

const BANG_MISSING_EOF_HINT =
  BANG_PROTOCOL_HINT +
  " For a missing EOF, reissue the same cell unchanged and append `! <EOF>` (or `!! <EOF>`, etc., matching the header depth) instead of reconstructing the payload.";

export function bangHintForFailure(source, error) {
  const edit = String(source ?? "");
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? "");
  const bangSyntaxFailure = /^BangSyntaxError:/i.test(message) || /bang syntax at line \d+:/i.test(message);
  if (bangSyntaxFailure) {
    return /missing !+ <EOF>/i.test(message) ? BANG_MISSING_EOF_HINT : BANG_PROTOCOL_HINT;
  }
  const inlinePatch = /\bhost\.patch\s*\(/.test(edit) && /\*\*\*\s+Begin Patch|\*\*\*\s+(?:Add|Update|Delete) File:/m.test(edit);
  if (
    inlinePatch &&
    /(?:hunk|context).*(?:mismatch|did not match|failed)|(?:mismatch|did not match).*(?:hunk|context)/i.test(message)
  ) {
    return BANG_PATCH_HUNK_HINT;
  }
  if (
    !/(?:SyntaxError|Invalid or unexpected token|Unexpected (?:token|string|identifier|end of input)|missing \) after argument list|unterminated)/i.test(
      message,
    )
  ) {
    return null;
  }
  if (/\bhost\.patch\s*\(/.test(edit)) return BANG_PATCH_ESCAPING_HINT;
  if (/\bhost\.write\s*\(/.test(edit)) return BANG_WRITE_ESCAPING_HINT;
  if (
    !/\bhost\.run\s*\(|\bhost\.open\s*\(|\bhost\.ns\.[A-Za-z_$][A-Za-z0-9_$]*\.run\s*\(/.test(edit)
  ) {
    return null;
  }
  return BANG_ESCAPING_HINT;
}

// Error details reach the client only when they are small, JSON-safe data.
function safeDetails(details) {
  if (!details || typeof details !== "object") return null;
  try {
    const text = JSON.stringify(details);
    return text.length <= 4000 ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

export function failureOutcome(error, source) {
  const outcome = {
    code: errorCodeOf(error) ?? GENERIC_ERROR_CODE,
    error: error instanceof Error ? error.message : String(error),
  };
  const details = safeDetails(error.details);
  if (details) outcome.details = details;
  if (error.hostTraceback) outcome.traceback = String(error.hostTraceback);
  const hint = bangHintForFailure(source, error);
  if (hint) outcome.hint = hint;
  if (error.logs?.length) outcome.logs = error.logs;
  if (error.unboundResults?.length) outcome.unboundResults = error.unboundResults;
  return outcome;
}
