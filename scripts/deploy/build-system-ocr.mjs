import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../native/system-ocr/", import.meta.url));
const result = spawnSync(process.platform === "win32" ? "cargo.exe" : "cargo", ["build", "--release", "--manifest-path", path.join(root, "Cargo.toml")], {
  cwd: root,
  stdio: "inherit",
});
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status || 1);

const extension = process.platform === "win32" ? "dll" : process.platform === "darwin" ? "dylib" : "so";
const library = path.join(root, "target", "release", `system_ocr_napi.${extension}`);
const destination = path.join(root, "system-ocr.node");
fs.copyFileSync(library, destination);
console.log(`Installed Host OCR native addon: ${destination}`);
