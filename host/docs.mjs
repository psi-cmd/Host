import fs from "node:fs";
import { HostError } from "./errors.mjs";

// Named topics keep discovery cheap and prevent user input becoming a file path.
// This table is the only topic index: host.doc() and the README manual's
// {{host_doc_index}} token are both rendered from it.
const topics = new Map([
  ["runtime", ["failure details, reserved namespace keys, and seek() options", "host/runtime.md"]],
  ["profiles", ["admin/UAC consoles, flow-local adapters and SSH, remote Hosts, HostLink, and profile helpers", "host-profiles.md"]],
  ["bang", ["raw run/console/write/patch/readme/host_apply grammar, result binding, and nested delimiters", "host/bang.md"]],
  ["files", ["profile routing, text/byte APIs, read projection, and patch hunk diagnostics", "host/files.md"]],
  ["messaging", ["peer mail, inbox history, listeners, and Self provider binding", "host/messaging.md"]],
  ["tasks", ["persistent work, claims, reports, threads, and timeout observation", "host/tasks.md"]],
  ["observe", ["image/audio inputs and inline versus media-handle transport", "host/observe.md"]],
  ["ocr", ["local Windows OCR: image inputs, recognized text, and pixel word boxes", "host/ocr.md"]],
  ["automation", ["browser, CDP, desktop, and GUI handle semantics", "host/automation.md"]],
  ["frida", ["native sessions, control endpoints, byte results, and probes", "host/frida.md"]],
  ["mcp", ["configured nested MCP clients", "host/mcp.md"]],
  ["elevated", ["capability authoring, factories, background access, and routines", "host/elevated.md"]],
  ["attach", ["operator Node REPL attachment and detach lifecycle", "host/attach.md"]],
]);

export const HOST_DOC_INDEX_TOKEN = "{{host_doc_index}}";

export function listHostDocTopics() {
  return [...topics].map(([name, [summary]]) => ({ name, summary }));
}

/** One line per topic, as listed in host.doc() and the README manual. */
export function renderHostDocIndex() {
  return [...topics].map(([name, [summary]]) => `- \`host.doc("${name}")\` — ${summary}.`).join("\n");
}

const index = [
  "# Host documentation",
  "",
  "Call host.doc(topic) for one topic's full text. Calls are synchronous and read-only.",
  "",
  renderHostDocIndex(),
  "",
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
