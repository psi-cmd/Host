import { HostError } from "./errors.mjs";

// The exact-match contract shared by host.replace on the Host filesystem and on
// profiles that serve their own files: one match unless replaceAll is set.

function replaceError(message, code, details) {
  const error = new HostError(code, message, { details });
  error.name = "HostFileError";
  return error;
}

export function countExact(haystack, needle) {
  if (needle === "") return 0;
  let count = 0;
  let from = 0;
  while (from <= haystack.length) {
    const idx = haystack.indexOf(needle, from);
    if (idx < 0) break;
    count += 1;
    from = idx + needle.length;
  }
  return count;
}

/** Validate host.replace's old/new arguments before any file is touched. */
export function assertReplaceArgs(oldText, newText) {
  if (typeof oldText !== "string" || typeof newText !== "string") {
    throw replaceError("host.replace old and new must be strings.", "HOST_FILE_ERROR");
  }
  if (oldText === "") throw replaceError("host.replace old text must be non-empty.", "HOST_FILE_ERROR");
}

/** Apply host.replace to `text`; `label` names the file in errors. */
export function replaceExactText(text, oldText, newText, { replaceAll = false, label = "file" } = {}) {
  assertReplaceArgs(oldText, newText);
  const matches = countExact(text, oldText);
  if (matches === 0) {
    throw replaceError(`host.replace found 0 matches in ${label}`, "HOST_REPLACE_NO_MATCH");
  }
  if (matches > 1 && !replaceAll) {
    throw replaceError(
      `host.replace found ${matches} matches in ${label}; pass { replaceAll: true } to replace every occurrence`,
      "HOST_REPLACE_AMBIGUOUS_MATCH",
      { matches },
    );
  }
  if (replaceAll) return { text: text.split(oldText).join(newText), replaced: matches };
  const at = text.indexOf(oldText);
  return { text: text.slice(0, at) + newText + text.slice(at + oldText.length), replaced: 1 };
}
