#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { buildHostReadmeFirstManual } from "./mcp.mjs";

const text = `${buildHostReadmeFirstManual().trimEnd()}\n`;
const output = process.argv[2];

if (!output || output === "-") {
  process.stdout.write(text);
} else {
  const target = path.resolve(output);
  fs.writeFileSync(target, text, "utf8");
  process.stderr.write(`Exported Host README_FIRST to ${target}\n`);
}
