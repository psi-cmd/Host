function jsString(value) {
  return JSON.stringify(String(value));
}

export function renderHostLinkJavaScriptExecBootstrap({ url, profile, reconnectMs = 1000, askPassword = false, localToken = "" } = {}) {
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
  // HostLink authentication: a password when the Host requires one (set
  // globalThis.HOSTLINK_PASSWORD before pasting to skip the prompt), or a
  // pairing code to approve on the Host; the device key it returns lets
  // reconnects skip pairing for as long as this page lives.
  const __hostPassword = ${askPassword ? `String(globalThis.HOSTLINK_PASSWORD ?? (typeof prompt === "function" ? prompt("HostLink password for profile " + __hostProfile) ?? "" : ""))` : `""`};
  // Present only when this bootstrap was fetched with the local token.
  const __hostLocalToken = ${JSON.stringify(String(localToken || ""))};
  let __hostDeviceKey = "";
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
  const __hostDecode = (data) => {
    if (typeof data === "string") return data;
    if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data));
    if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data);
    return String(data);
  };
  // A response goes back on the socket that carried its request; if that
  // socket has closed, the response is dropped, never sent on a newer one.
  const __hostSend = (socket, message) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  };
  const __hostExecute = async (socket, id, params) => {
    try {
      const value = await __hostEvaluate(String(params?.source || ""));
      const text = __hostText(value);
      __hostSend(socket, {
        jsonrpc: "2.0",
        id,
        result: { stdout: value === undefined ? "" : text + "\\n", stderr: "", value: __hostWire(value) },
      });
    } catch (error) {
      const name = String(error?.name || "Error");
      const messageText = String(error?.message || error);
      const stack = String(error?.stack || "");
      __hostSend(socket, {
        jsonrpc: "2.0",
        id,
        error: {
          code: 1,
          message: messageText,
          data: { stdout: "", stderr: (stack || name + ": " + messageText) + "\\n", error: { name, message: messageText, stack } },
        },
      });
    }
  };
  const __hostConnect = () => {
    if (__hostStopped) return;
    const socket = new WebSocket(__hostUrl, ["hostlink.v2"]);
    socket.binaryType = "arraybuffer";
    __hostSocket = socket;
    socket.addEventListener("open", () => {
      __hostSend(socket, {
        jsonrpc: "2.0",
        id: 1,
        method: "hostlink.hello",
        params: {
          profile: __hostProfile,
          kind: "exec",
          language: "javascript",
          client: { name: "exec.js", version: "3" },
          ...(__hostPassword ? { password: __hostPassword } : {}),
          ...(__hostLocalToken ? { localToken: __hostLocalToken } : {}),
          ...(__hostDeviceKey ? { deviceKey: __hostDeviceKey } : {}),
        },
      });
    });
    socket.addEventListener("message", (event) => {
      let message;
      try { message = JSON.parse(__hostDecode(event.data)); }
      catch { return; }
      if (!message || message.jsonrpc !== "2.0") return;
      if (message.method === "exec.run" && message.id != null) {
        void __hostExecute(socket, message.id, message.params);
      } else if (message.method === "hostlink.pairing") {
        const code = String(message.params?.code || "");
        const minutes = Math.round(Number(message.params?.expiresInSec || 600) / 60);
        console.warn("HostLink pairing code for " + __hostProfile + ": " + code + "\\nApprove it on the Host machine within " + minutes + " minutes: npm run host:approve -- " + code);
      } else if (message.id === 1 && message.result) {
        if (message.result.deviceKey) __hostDeviceKey = String(message.result.deviceKey);
      } else if (message.method === "hostlink.replaced") {
        // A newer connection owns this profile name: stop for good.
        __hostStopped = true;
        try { socket.close(); } catch {}
      } else if (message.method !== undefined && message.id != null) {
        __hostSend(socket, { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "unsupported method " + message.method } });
      } else if (message.id === 1 && message.error) {
        __hostStopped = true;
        console.error("HostLink refused this profile: " + message.error.message);
      }
      // $/cancelRequest cannot interrupt running code; the result is still sent.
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
