import { loadLocalSecrets } from "../load-secrets.mjs";

// Host process defaults. The environment names keep their historical
// MCP_WSL_* spelling so existing deployments need no change.
loadLocalSecrets();

export const HOST_DEFAULT_WSL_USER = process.env.MCP_WSL_USER ?? "psi-cmd";
export const HOST_COMMAND_TIMEOUT_MS = Number(process.env.MCP_WSL_COMMAND_TIMEOUT_MS ?? 30000);
export const HOST_MAX_COMMAND_TIMEOUT_MS = Number(process.env.MCP_WSL_MAX_COMMAND_TIMEOUT_MS ?? 300000);
export const HOST_MAX_OUTPUT_CHARS = Number(process.env.MCP_WSL_MAX_OUTPUT_CHARS ?? 20000);
