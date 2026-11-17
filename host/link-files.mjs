import { applyChunksToText, parsePatch } from "./v4a.mjs";
import { normalizeHostLinkShell } from "./link-profile.mjs";
import { psSingleQuote, shSingleQuote } from "./shell-quote.mjs";
import { assertReplaceArgs, replaceExactText } from "./text-replace.mjs";

const REMOTE_MISSING_STATUS = 44;
const REMOTE_IO_OUTPUT_CHARS = 12_000_000;

function byteLength(text) {
  return Buffer.byteLength(String(text), "utf8");
}

function normalizeBytes(value) {
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  throw new TypeError("HostLink byte body must be a Buffer, ArrayBuffer, or ArrayBuffer view");
}

function normalizePath(filePath) {
  const value = String(filePath ?? "");
  if (!value) throw new Error("HostLink file path must be non-empty");
  if (value.includes("\0")) throw new Error("HostLink file path must not contain NUL");
  return value;
}

function encodedBody(body) {
  return Buffer.from(String(body), "utf8").toString("base64");
}

export function hostLinkReadTextCommand(shell, filePath) {
  const normalized = normalizeHostLinkShell(shell);
  const p = normalizePath(filePath);
  if (normalized === "pwsh") {
    return [
      `$p = ${psSingleQuote(p)}`,
      `if (-not [IO.File]::Exists($p)) { exit ${REMOTE_MISSING_STATUS} }`,
      `[Console]::Write([Convert]::ToBase64String([IO.File]::ReadAllBytes($p)))`,
    ].join("; ");
  }
  const qp = shSingleQuote(p);
  return `p=${qp}; if [ ! -f "$p" ]; then exit ${REMOTE_MISSING_STATUS}; fi; base64 < "$p" | tr -d '\\r\\n'`;
}

export function hostLinkWriteTextCommand(shell, filePath, body) {
  const normalized = normalizeHostLinkShell(shell);
  const p = normalizePath(filePath);
  const b64 = encodedBody(body);
  if (normalized === "pwsh") {
    return [
      `$p = ${psSingleQuote(p)}`,
      `$dir = [IO.Path]::GetDirectoryName($p)`,
      `if ($dir) { [IO.Directory]::CreateDirectory($dir) | Out-Null }`,
      `$tmp = $p + '.hostlink.' + $PID`,
      `try { [IO.File]::WriteAllBytes($tmp, [Convert]::FromBase64String('${b64}')); Move-Item -LiteralPath $tmp -Destination $p -Force } finally { if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue } }`,
    ].join("; ");
  }
  const qp = shSingleQuote(p);
  const qdata = shSingleQuote(b64);
  return [
    `p=${qp}`,
    `d=${'${p%/*}'}`,
    `if [ "$d" = "$p" ]; then d=.; elif [ -z "$d" ]; then d=/; fi`,
    `mkdir -p "$d" || exit $?`,
    `tmp="${'${p}'}.hostlink.$$"`,
    `data=${qdata}`,
    `if printf '%s' "$data" | base64 -d > "$tmp" 2>/dev/null; then :; elif printf '%s' "$data" | base64 -D > "$tmp" 2>/dev/null; then :; else rm -f "$tmp"; exit 45; fi`,
    `mv -f "$tmp" "$p"`,
  ].join("; ");
}

export function hostLinkDeleteCommand(shell, filePath) {
  const normalized = normalizeHostLinkShell(shell);
  const p = normalizePath(filePath);
  if (normalized === "pwsh") {
    return `$p = ${psSingleQuote(p)}; if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Force }`;
  }
  return `p=${shSingleQuote(p)}; if [ -e "$p" ] || [ -L "$p" ]; then rm -f "$p"; fi`;
}

function commandFailure(label, result) {
  const detail = String(result?.stderr || result?.stdout || `exit ${result?.status ?? "unknown"}`).trim();
  const error = new Error(`${label}: ${detail || "remote command failed"}`);
  error.name = "HostLinkFileError";
  return error;
}

function decodeRemoteText(result, filePath) {
  if (result?.stdoutTruncated || result?.outputTruncated) {
    throw new Error(`HostLink read output was truncated for ${filePath}`);
  }
  const b64 = String(result?.stdout || "").trim();
  if (b64 && (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 !== 0)) {
    throw new Error(`HostLink read returned invalid base64 for ${filePath}`);
  }
  return Buffer.from(b64, "base64").toString("utf8");
}

export async function applyHostLinkPatch(v4aText, backend) {
  const parsed = parsePatch(v4aText);
  if (parsed.hunks.length === 0) throw new Error("No files were modified.");
  const files = new Map();
  const moves = [];
  const load = async (filePath) => {
    const path = normalizePath(filePath);
    if (files.has(path)) return files.get(path);
    const text = await backend.readOptional(path);
    const entry = { path, onDisk: text != null, text };
    files.set(path, entry);
    return entry;
  };

  // Preflight the complete V4A patch before mutating the remote machine.
  for (const hunk of parsed.hunks) {
    const entry = await load(hunk.path);
    if (hunk.type === "add") {
      entry.text = hunk.contents;
      continue;
    }
    if (hunk.type === "delete") {
      if (entry.text == null) throw new Error(`file not found: ${entry.path}`);
      entry.text = null;
      continue;
    }
    if (entry.text == null) throw new Error(`file not found: ${entry.path}`);
    const next = applyChunksToText(entry.text, hunk.chunks, entry.path);
    if (hunk.movePath) {
      const target = await load(hunk.movePath);
      target.text = next;
      entry.text = null;
      moves.push({ from: entry.path, to: target.path });
    } else {
      entry.text = next;
    }
  }

  const added = [];
  const modified = [];
  const deleted = [];
  for (const entry of files.values()) {
    if (entry.text == null) {
      if (entry.onDisk) {
        await backend.remove(entry.path);
        deleted.push({ path: entry.path });
      }
      continue;
    }
    await backend.write(entry.path, entry.text);
    const row = { path: entry.path, bytes: byteLength(entry.text) };
    if (entry.onDisk) modified.push(row);
    else added.push(row);
  }

  for (const move of moves) {
    const take = (rows) => {
      const index = rows.findIndex((row) => row.path === move.to);
      return index >= 0 ? rows.splice(index, 1)[0] : null;
    };
    const row = take(added) || take(modified);
    const deletedIndex = deleted.findIndex((item) => item.path === move.from);
    if (deletedIndex >= 0) deleted.splice(deletedIndex, 1);
    if (row) modified.push({ path: move.from, bytes: row.bytes, movedTo: move.to });
  }
  return { added, modified, deleted };
}

export function createHostLinkFileOps({ shell, execute, fileOps = null }) {
  const normalized = normalizeHostLinkShell(shell);
  if (!fileOps && typeof execute !== "function") throw new TypeError("HostLink file ops require execute(command, options)");
  const run = async (command, label, { maxOutputChars = 20000 } = {}) => {
    const result = await execute(command, { maxOutputChars });
    return { result, label };
  };
  const shellBackend = {
    async readOptional(filePath) {
      const { result } = await run(hostLinkReadTextCommand(normalized, filePath), `HostLink read failed for ${filePath}`, {
        maxOutputChars: REMOTE_IO_OUTPUT_CHARS,
      });
      if (result?.status === REMOTE_MISSING_STATUS) return null;
      if (result?.status !== 0 || result?.error) throw commandFailure(`HostLink read failed for ${filePath}`, result);
      return decodeRemoteText(result, filePath);
    },
    async write(filePath, body) {
      const { result } = await run(hostLinkWriteTextCommand(normalized, filePath, body), `HostLink write failed for ${filePath}`);
      if (result?.status !== 0 || result?.error) throw commandFailure(`HostLink write failed for ${filePath}`, result);
    },
    async remove(filePath) {
      const { result } = await run(hostLinkDeleteCommand(normalized, filePath), `HostLink delete failed for ${filePath}`);
      if (result?.status !== 0 || result?.error) throw commandFailure(`HostLink delete failed for ${filePath}`, result);
    },
  };
  const backend = fileOps ? {
    async readBytesOptional(filePath) {
      const value = await fileOps.readBytes(normalizePath(filePath), { missingOk: true });
      return value == null ? null : normalizeBytes(value);
    },
    async readOptional(filePath) {
      const bytes = await this.readBytesOptional(filePath);
      return bytes == null ? null : bytes.toString("utf8");
    },
    async writeBytes(filePath, bytes) {
      await fileOps.writeBytes(normalizePath(filePath), normalizeBytes(bytes));
    },
    async write(filePath, body) {
      await this.writeBytes(filePath, Buffer.from(String(body), "utf8"));
    },
    async remove(filePath) {
      await fileOps.remove(normalizePath(filePath));
    },
  } : {
    ...shellBackend,
    async readBytesOptional(filePath) {
      const text = await shellBackend.readOptional(filePath);
      return text == null ? null : Buffer.from(text, "utf8");
    },
    async writeBytes(filePath, bytes) {
      await shellBackend.write(filePath, normalizeBytes(bytes).toString("utf8"));
    },
  };
  return Object.freeze({
    async read(filePath) {
      const path = normalizePath(filePath);
      const text = await backend.readOptional(path);
      if (text == null) throw new Error(`file not found: ${path}`);
      return { path, text, bytes: byteLength(text) };
    },
    async readBytes(filePath) {
      const path = normalizePath(filePath);
      const bytes = await backend.readBytesOptional(path);
      if (bytes == null) throw new Error(`file not found: ${path}`);
      return bytes;
    },
    async write(filePath, body) {
      if (typeof body !== "string") throw new TypeError("host.write body must be a string.");
      const path = normalizePath(filePath);
      await backend.write(path, body);
      return { path, bytes: byteLength(body) };
    },
    async writeBytes(filePath, body) {
      const path = normalizePath(filePath);
      const bytes = normalizeBytes(body);
      await backend.writeBytes(path, bytes);
      return { path, bytes: bytes.length };
    },
    // Read, match and write back whole: a match failure leaves the remote file
    // untouched, and the write commits atomically like host.write.
    async replace(filePath, oldText, newText, opts = {}) {
      assertReplaceArgs(oldText, newText);
      const path = normalizePath(filePath);
      const text = await backend.readOptional(path);
      if (text == null) throw new Error(`file not found: ${path}`);
      const { text: next, replaced } = replaceExactText(text, oldText, newText, {
        replaceAll: Boolean(opts?.replaceAll),
        label: path,
      });
      await backend.write(path, next);
      return { path, bytes: byteLength(next), replaced };
    },
    patch(v4aText) {
      return applyHostLinkPatch(v4aText, backend);
    },
  });
}
