import { createClaudeCapability } from "./runtime.mjs";

export default async ({ host, cacheDir }) => createClaudeCapability({ host, cacheDir });
