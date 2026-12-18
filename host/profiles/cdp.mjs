import { isHostCdpHandle } from "../automation/cdp.mjs";

function formatEvaluatedValue(value) {
  if (typeof value === "string") return value;
  return JSON.stringify(value) ?? String(value);
}

// Convert an attached CDP target into a direct-execution profile adapter.
// Registration and CDP handle retention remain the caller's responsibility.
export function createCdpPageProfile(page) {
  if (!isHostCdpHandle(page)) {
    throw new Error("CDP page profile helper requires a host.cdp.attach/newPage handle");
  }
  return Object.freeze({
    description: `CDP JavaScript target ${page.targetId}`,
    async execute(source, context = {}) {
      if (page.closed) throw new Error(`CDP target ${page.targetId} is closed`);
      // Match DevTools Console semantics: top-level await and let re-declaration.
      const response = await page.eval(String(source), { replMode: true }, { timeoutMs: context.timeoutMs });
      if (response.exceptionDetails) {
        const details = response.exceptionDetails;
        const message = details.exception?.description || details.text || "JavaScript evaluation failed";
        return { status: 1, stderr: message, error: { name: "Error", message } };
      }
      const remote = response.result ?? {};
      if (remote.type === "undefined") return { status: 0, stdout: "undefined" };
      // Undefined and non-by-value results have no JSON value; retain the
      // CDP descriptor for callers that want to follow up using page.send().
      const value = Object.hasOwn(remote, "value") ? remote.value
        : Object.hasOwn(remote, "unserializableValue") ? remote.unserializableValue
        : remote;
      return { status: 0, stdout: formatEvaluatedValue(value), value };
    },
  });
}
