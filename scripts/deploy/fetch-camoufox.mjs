// Downloads the Camoufox browser into the directory host.browser checks
// (CAMOUFOX_INSTALL_DIR, default ~/.cache/camoufox). camoufox-js's own fetch
// command defaults to a different per-user cache directory.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { ensureCamoufoxInstallDir } from "../../host/automation/browser.mjs";

const installDir = ensureCamoufoxInstallDir();
const require = createRequire(import.meta.url);
const cli = path.join(path.dirname(require.resolve("camoufox-js/package.json")), "dist", "__main__.js");
console.log(`Fetching Camoufox into ${installDir}`);
const result = spawnSync(process.execPath, [cli, "fetch"], { stdio: "inherit", env: process.env });
process.exit(result.status ?? 1);
