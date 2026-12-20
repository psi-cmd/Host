import path from "node:path";
import { OPERATOR_ROOT, PACKAGE_ROOT } from "../shared/operator-root.mjs";
import { localGatewayOrigin, localTokenFile } from "../shared/local-token.mjs";

// How the gateway mounts this Host when gateway_mcp.json does not say
// otherwise. server.mjs hands these entries to the gateway as config
// defaults, so a new deployment serves Host without writing them by hand and
// the gateway itself stays unaware of Host.

export const HOST_SCOPE = "host";
export const HOST_LINK_PATH = "/host-link";
export const HOST_LINK_DEFAULT_PORT = 8792;

const HOST_SERVER_INSTRUCTIONS =
  "Start a normal Host flow with README_FIRST() once before its first normal use, then reuse the flow id it returns directly for later Host calls. Call it again only when Host or an explicit handoff/subtask contract requires re-orientation.";

// Northbound tool text. Clients see these shorter descriptions; the full
// contracts live in README_FIRST and host.doc().
const HOST_TOOL_OVERRIDES = {
  host_apply: {
    title: "Host apply",
    description: "Apply one host-console edit.",
    inputSchema: {
      type: "object",
      properties: {
        edit: { type: "string", description: "Host-console edit to apply." },
        id: { type: "string", description: "Flow id returned by README_FIRST." },
        timeout: {
          type: "number",
          default: 25000,
          description: "Foreground wait in milliseconds. On expiry inspect execution.id instead of retrying (default 25000, maximum 30000).",
        },
      },
      required: ["edit"],
      additionalProperties: false,
    },
  },
};

/** The loopback port of the Host sidecar: HOST_LINK_HTTP_PORT, else 8792. */
export function hostLinkPort(env = process.env) {
  const raw = String(env.HOST_LINK_HTTP_PORT ?? "").trim();
  if (raw === "") return HOST_LINK_DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`HOST_LINK_HTTP_PORT must be a TCP port number, got "${raw}".`);
  }
  return port;
}

/** gateway_mcp.json entries that mount Host at scope "host" and forward /host-link to its sidecar. */
export function hostGatewayMount({ env = process.env, nodePath = process.execPath } = {}) {
  const port = hostLinkPort(env);
  return {
    httpForwards: [{ path: HOST_LINK_PATH, upstream: `http://127.0.0.1:${port}` }],
    sources: [
      {
        id: "host",
        title: "Host Console",
        scope: HOST_SCOPE,
        requestTimeoutMs: 900000,
        ensure: {
          restart: true,
          disconnectHint: "The Host backend disconnected and is restarting; its in-process host.ns state is gone.",
        },
        upstream: {
          command: nodePath,
          args: [path.join(PACKAGE_ROOT, "host", "mcp.mjs")],
          cwd: OPERATOR_ROOT,
          env: {
            HOST_HOME: OPERATOR_ROOT,
            HOST_LINK_HTTP_PORT: String(port),
            // The child does not inherit the gateway's environment: tell it
            // where local clients reach the gateway and which token they show.
            HOST_GATEWAY_URL: localGatewayOrigin(env),
            HOST_LOCAL_TOKEN_FILE: localTokenFile(env),
            ...(env.HOST_BASH_EXE ? { HOST_BASH_EXE: env.HOST_BASH_EXE } : {}),
            ...(env.HOST_OTEL_TRACES_FILE ? { HOST_OTEL_TRACES_FILE: env.HOST_OTEL_TRACES_FILE } : {}),
          },
        },
        export: {
          allowTools: ["README_FIRST", "host_apply"],
          serverInstructions: HOST_SERVER_INSTRUCTIONS,
          toolOverrides: HOST_TOOL_OVERRIDES,
        },
      },
    ],
  };
}
