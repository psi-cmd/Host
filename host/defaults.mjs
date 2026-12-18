import os from "node:os";
import { loadLocalSecrets } from "../shared/load-secrets.mjs";

// Host process defaults. The environment names keep their historical
// MCP_WSL_* spelling so existing deployments need no change.
loadLocalSecrets();

// The WSL guest user defaults to the local account name; set MCP_WSL_USER
// when the distro user differs.
export const HOST_DEFAULT_WSL_USER = String(process.env.MCP_WSL_USER || "").trim() || os.userInfo().username;
export const HOST_COMMAND_TIMEOUT_MS = Number(process.env.MCP_WSL_COMMAND_TIMEOUT_MS ?? 30000);
export const HOST_MAX_COMMAND_TIMEOUT_MS = Number(process.env.MCP_WSL_MAX_COMMAND_TIMEOUT_MS ?? 300000);
export const HOST_MAX_OUTPUT_CHARS = Number(process.env.MCP_WSL_MAX_OUTPUT_CHARS ?? 20000);
