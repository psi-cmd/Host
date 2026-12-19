#!/usr/bin/env node
import crypto from "node:crypto";
import net from "node:net";
import { frameHostLinkCommand, normalizeHostLinkShell } from "./profile.mjs";
import { localTokenFile, readLocalToken } from "../../shared/local-token.mjs";

const HOST_LINK_INTERNAL_OPEN_PATH = "/__host-link/open";

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if (!key?.startsWith("--") || value == null) throw new Error(`invalid HostLink proxy argument near ${JSON.stringify(key)}`);
    out[key.slice(2)] = value;
  }
  return out;
}

function readAll(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    stream.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    stream.once("error", reject);
  });
}

function readUntil(socket, delimiter, initial = Buffer.alloc(0), maxBytes = 16384) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.from(initial);
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const finishIfReady = () => {
      if (buffer.length > maxBytes) {
        cleanup();
        reject(new Error("HostLink receiver response is too large"));
        return true;
      }
      const index = buffer.indexOf(delimiter);
      if (index < 0) return false;
      cleanup();
      socket.pause();
      resolve({ head: buffer.subarray(0, index), rest: buffer.subarray(index + delimiter.length) });
      return true;
    };
    const onError = (error) => { cleanup(); reject(error); };
    const onClose = () => { cleanup(); reject(new Error("HostLink receiver closed during handshake")); };
    const onData = (chunk) => { buffer = Buffer.concat([buffer, chunk]); finishIfReady(); };
    if (finishIfReady()) return;
    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
    socket.resume();
  });
}

async function connectReceiver({ host, port, profile }) {
  const socket = net.createConnection({ host, port });
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  const path = `${HOST_LINK_INTERNAL_OPEN_PATH}?profile=${encodeURIComponent(profile)}`;
  const token = readLocalToken(localTokenFile());
  if (!token) {
    socket.destroy();
    throw new Error(`no local token at ${localTokenFile()}; start Host or the gateway once to create it`);
  }
  socket.write(`GET ${path} HTTP/1.1\r\nHost: ${host}:${port}\r\nAuthorization: Bearer ${token}\r\nConnection: Upgrade\r\nUpgrade: hostlink\r\n\r\n`);
  const response = await readUntil(socket, Buffer.from("\r\n\r\n"));
  const headerText = response.head.toString("utf8");
  if (!/^HTTP\/1\.[01] 101\b/.test(headerText)) {
    socket.destroy();
    throw new Error(headerText.split(/\r?\n/, 1)[0] || "HostLink receiver rejected profile");
  }
  const ready = await readUntil(socket, Buffer.from("\n"), response.rest, 4096);
  const readyLine = ready.head.toString("utf8").replace(/\r$/, "");
  if (!readyLine.startsWith("HOSTLINK/2 READY ")) {
    socket.destroy();
    throw new Error(readyLine || "HostLink receiver rejected profile");
  }
  socket.resume();
  return { socket, rest: ready.rest };
}

async function runConsole(options) {
  const { socket, rest } = await connectReceiver(options);
  if (rest.length) process.stdout.write(rest);
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
  socket.once("error", (error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
  socket.once("close", () => process.exit());
}

async function runOneShot(options) {
  const command = await readAll(process.stdin);
  const marker = `__HOST_LINK_${crypto.randomBytes(12).toString("hex")}__`;
  const end = new RegExp(`\\n?${marker}:(\\d+)\\r?\\n?`);
  const frame = `${frameHostLinkCommand(options.shell, command, marker)}\n`;
  const { socket, rest } = await connectReceiver(options);
  let pending = rest.toString("utf8");
  let done = false;

  const consume = () => {
    const match = end.exec(pending);
    if (match) {
      const before = pending.slice(0, match.index);
      if (before) process.stdout.write(before);
      done = true;
      socket.destroy();
      process.exit(Number(match[1]) || 0);
      return;
    }
    const keep = Math.max(marker.length + 48, 256);
    if (pending.length > keep) {
      process.stdout.write(pending.slice(0, pending.length - keep));
      pending = pending.slice(-keep);
    }
  };

  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    pending += chunk;
    consume();
  });
  socket.once("error", (error) => {
    if (done) return;
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  });
  socket.once("close", () => {
    if (done) return;
    if (pending) process.stdout.write(pending);
    process.stderr.write("HostLink remote shell disconnected before command completion.\n");
    process.exit(1);
  });
  socket.write(frame);
  consume();
}

try {
  const args = parseArgs(process.argv.slice(2));
  const options = {
    host: args.host || "127.0.0.1",
    port: Number(args.port),
    profile: String(args.profile || "").trim().toLowerCase(),
    shell: normalizeHostLinkShell(args.shell),
  };
  if (!options.profile || !Number.isInteger(options.port)) throw new Error("HostLink proxy requires --profile and --port");
  if (args.mode === "console") await runConsole(options);
  else if (args.mode === "run") await runOneShot(options);
  else throw new Error(`unknown HostLink proxy mode ${JSON.stringify(args.mode)}`);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.stack || error.message : String(error)}\n`);
  process.exit(1);
}
