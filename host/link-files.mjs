import { applyChunksToText, parsePatch } from "./v4a.mjs";
import { assertReplaceArgs, replaceExactText } from "./text-replace.mjs";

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

/** Host file operations over a remote's file RPC (`fileOps`: readBytes, writeBytes, remove). */
export function createHostLinkFileOps({ fileOps }) {
  if (!fileOps) throw new TypeError("HostLink file ops require the remote's file RPC");
  const backend = {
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
