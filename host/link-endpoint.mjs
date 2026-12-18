import crypto from "node:crypto";
import { HOST_LINK_ERROR, HostLinkRpcError } from "./link-rpc.mjs";

// Primitives shared by every HostLink endpoint kind (message shells,
// WebSocket execution worlds and HTTP-poll execution worlds).

export function newConnectionId() {
  return `hl${crypto.randomBytes(8).toString("hex")}`;
}

/**
 * Map an `exec.run` answer to the result `host.run` returns: a result resolves
 * `{status: 0, ...}`, an execution error (code 1) resolves `{status: 1, ...}`,
 * and anything else is a transport failure the caller rejects with.
 */
export function executionOutcome(outcome) {
  if (outcome instanceof HostLinkRpcError) {
    if (outcome.code !== HOST_LINK_ERROR.execution) return { reject: outcome };
    const data = outcome.data && typeof outcome.data === "object" ? outcome.data : {};
    return {
      resolve: {
        status: 1,
        stdout: String(data.stdout ?? ""),
        stderr: String(data.stderr ?? ""),
        error: data.error && typeof data.error === "object" ? data.error : { name: "Error", message: outcome.message },
      },
    };
  }
  if (outcome instanceof Error) return { reject: outcome };
  const result = outcome && typeof outcome === "object" ? outcome : {};
  return {
    resolve: {
      status: 0,
      stdout: String(result.stdout ?? ""),
      stderr: String(result.stderr ?? ""),
      ...(Object.prototype.hasOwnProperty.call(result, "value") ? { value: result.value } : {}),
    },
  };
}

export function executionTimeoutError(id, timeoutMs) {
  return new Error(`HostLink execution ${id} timed out after ${timeoutMs}ms`);
}
