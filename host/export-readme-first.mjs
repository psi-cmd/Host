#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { buildHostReadmeFirstManual } from "./mcp.mjs";

const text = `${buildHostReadmeFirstManual().trimEnd()}\n`;
const output = process.argv[2];
// The size goes to stderr, so it never ends up in an exported file or a pipe.
const size = `${text.split("\n").length - 1} lines, ${text.length} characters`;

if (!output || output === "-") {
  process.stdout.write(text);
  process.stderr.write(`Host README_FIRST: ${size}\n`);
} else {
  const target = path.resolve(output);
  fs.writeFileSync(target, text, "utf8");
  process.stderr.write(`Exported Host README_FIRST to ${target} (${size})\n`);
}
