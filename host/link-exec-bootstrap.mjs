function jsString(value) {
  return JSON.stringify(String(value));
}

export function renderHostLinkJavaScriptExecBootstrap({ url, profile, reconnectMs = 1000 } = {}) {
  const targetUrl = String(url || "");
  const targetProfile = String(profile || "").trim().toLowerCase();
  if (!targetUrl) throw new Error("JavaScript execution bootstrap requires a WebSocket URL");
  if (!/^[a-z][a-z0-9-]*$/.test(targetProfile)) {
    throw new Error("JavaScript execution bootstrap profile must be lowercase letters, digits, and hyphens");
  }
  const retry = Math.max(250, Number(reconnectMs) || 1000);
  return `(() => {
  const __hostUrl = ${jsString(targetUrl)};
  const __hostProfile = ${jsString(targetProfile)};
  const __hostRetryMs = ${Math.floor(retry)};
  const __hostEvaluate = (source) => eval(source);
  const __hostText = (value) => {
    if (typeof value === "string") return value;
    if (value === undefined) return "undefined";
    if (typeof value === "bigint") return value.toString() + "n";
    if (typeof value === "function") return String(value);
    try {
      const json = JSON.stringify(value);
      if (json !== undefined && json !== "{}") return json;
    } catch {}
    try { return String(value); } catch { return Object.prototype.toString.call(value); }
  };
  const __hostWire = (value, depth = 0, seen = new WeakSet()) => {
    if (value === null || typeof value === "string" || typeof value === "boolean") return value;
    if (typeof value === "number") return Number.isFinite(value) ? value : { type: "number", value: String(value) };
    if (typeof value === "undefined") return { type: "undefined" };
    if (typeof value === "bigint") return { type: "bigint", value: value.toString() };
    if (typeof value === "function") return { type: "function", name: value.name || "", preview: String(value).slice(0, 4000) };
    if (depth >= 4) return { type: value?.constructor?.name || "object", preview: __hostText(value).slice(0, 1000) };
    if (typeof value !== "object") return __hostText(value);
    if (seen.has(value)) return { type: "circular", preview: __hostText(value).slice(0, 1000) };
    seen.add(value);
    if (Array.isArray(value)) return value.slice(0, 100).map((item) => __hostWire(item, depth + 1, seen));
    if (value instanceof Error) return { type: value.name || "Error", message: value.message || "", stack: value.stack || "" };
    if (typeof Node !== "undefined" && value instanceof Node) {
      return {
        type: value.constructor?.name || "Node",
        nodeName: value.nodeName || "",
        id: value.id || "",
        className: typeof value.className === "string" ? value.className : "",
        textContent: String(value.textContent || "").slice(0, 4000),
        outerHTML: typeof value.outerHTML === "string" ? value.outerHTML.slice(0, 8000) : "",
      };
    }
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      const out = {};
      for (const key of Object.keys(value).slice(0, 100)) {
        try { out[key] = __hostWire(value[key], depth + 1, seen); }
        catch (error) { out[key] = { type: "error", message: String(error?.message || error) }; }
      }
      return out;
    }
    return {
      type: value.constructor?.name || Object.prototype.toString.call(value),
      preview: __hostText(value).slice(0, 4000),
      keys: Object.keys(value).slice(0, 100),
    };
  };
  let __hostSocket = null;
  let __hostStopped = false;
  let __hostChain = Promise.resolve();
  const __hostDecode = (data) => {
    if (typeof data === "string") return data;
    if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data));
    if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data);
    return String(data);
  };
  const __hostSend = (message) => {
    if (__hostSocket?.readyState === WebSocket.OPEN) __hostSocket.send(JSON.stringify(message) + "\\n");
  };
  const __hostExecute = async (message) => {
    if (!message || message.type !== "execute") return;
    try {
      const value = await __hostEvaluate(String(message.source || ""));
      const text = __hostText(value);
      __hostSend({
        type: "result",
        id: message.id,
        status: 0,
        stdout: value === undefined ? "" : text + "\\n",
        stderr: "",
        value: __hostWire(value),
      });
    } catch (error) {
      const name = String(error?.name || "Error");
      const messageText = String(error?.message || error);
      const stack = String(error?.stack || "");
      __hostSend({
        type: "result",
        id: message.id,
        status: 1,
        stdout: "",
        stderr: (stack || name + ": " + messageText) + "\\n",
        error: { name, message: messageText, stack },
      });
    }
  };
  const __hostConnect = () => {
    if (__hostStopped) return;
    const socket = new WebSocket(__hostUrl);
    socket.binaryType = "arraybuffer";
    __hostSocket = socket;
    socket.addEventListener("open", () => {
      socket.send("HOSTLINK/1 EXEC " + __hostProfile + " javascript\\n");
    });
    socket.addEventListener("message", (event) => {
      const text = __hostDecode(event.data);
      for (const line of text.split(/\\r?\\n/)) {
        if (!line.trim()) continue;
        let message;
        try { message = JSON.parse(line); }
        catch { continue; }
        __hostChain = __hostChain.then(() => __hostExecute(message));
      }
    });
    socket.addEventListener("close", () => {
      if (!__hostStopped && __hostSocket === socket) setTimeout(__hostConnect, __hostRetryMs);
    });
  };
  __hostConnect();
  return Object.freeze({
    profile: __hostProfile,
    language: "javascript",
    get socket() { return __hostSocket; },
    close() {
      __hostStopped = true;
      try { __hostSocket?.close(); } catch {}
    },
  });
})()`;
}
