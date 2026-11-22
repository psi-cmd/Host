import fs from "node:fs";
import { HostError } from "./errors.mjs";

// Named topics keep discovery cheap and prevent user input becoming a file path.
// Profiles retain their existing document and public entry point.
const topics = new Map([
  ["runtime", ["Flow state, handle retention, timers, errors, and bounded output", "host/runtime.md"]],
  ["profiles", ["Execution, consoles, UAC, SSH, remote Hosts, adapters, and HostLink", "host-profiles.md"]],
  ["bang", ["Raw run/console/write/patch/readme/host_apply grammar and result binding", "host/bang.md"]],
  ["files", ["Workspace routing, text/bytes, patches, and source discovery", "host/files.md"]],
  ["messaging", ["Peer mail, history, listeners, and Self provider binding", "host/messaging.md"]],
  ["tasks", ["Persistent work, claims, reports, threads, and timeout observation", "host/tasks.md"]],
  ["observe", ["Images/audio and inline versus media-handle transport", "host/observe.md"]],
  ["ocr", ["Local OCR for screenshots and image bytes", "host/ocr.md"]],
  ["automation", ["Browser, CDP, desktop, and GUI handle semantics", "host/automation.md"]],
  ["frida", ["Sessions, control endpoints, byte results, and native probes", "host/frida.md"]],
  ["mcp", ["Configured nested MCP clients and their README latch", "host/mcp.md"]],
  ["elevated", ["Capability loading, authoring, factories, and routines", "host/elevated.md"]],
  ["attach", ["Operator Node REPL attachment and detach lifecycle", "host/attach.md"]],
]);

export function listHostDocTopics() {
  return [...topics].map(([name, [summary]]) => ({ name, summary }));
}

const index = [
  "# Host documentation",
  "",
  "Call host.doc(topic) for one topic's full text. Calls are synchronous and read-only.",
  ...[...topics].map(([name, [summary]]) => `- host.doc("${name}") — ${summary}`),
  "",
  "host.profiles.doc() returns the same document as host.doc(\"profiles\").",
  "For domain capabilities, use host.elevated.list() and host.elevated.doc(name).",
].join("\n");

export function readHostDoc(topic) {
  if (topic === undefined) return index;
  const entry = typeof topic === "string" ? topics.get(topic) : undefined;
  if (!entry) {
    throw new HostError(
      "HOST_DOC_TOPIC_UNKNOWN",
      "Unknown Host documentation topic. Call host.doc() for available topics.",
      { details: { topics: [...topics.keys()] } },
    );
  }
  return fs.readFileSync(new URL("../skills/" + entry[1], import.meta.url), "utf8");
}
