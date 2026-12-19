// Import first in a test that exercises the HostLink protocol rather than its
// authentication: it gives the process its own local token file, so tests
// never touch the deployment's, and turns pairing off, so a test remote
// registers without a code. host/link/auth.test.mjs covers authentication.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureLocalToken } from "../../shared/local-token.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hostlink-test-token-"));
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
process.env.HOST_LOCAL_TOKEN_FILE = path.join(dir, "local-token");
process.env.HOST_LINK_PAIRING = "false";

export const testLocalToken = ensureLocalToken(process.env.HOST_LOCAL_TOKEN_FILE).token;
