import assert from "node:assert/strict";
import test from "node:test";
import { requestHostRestart, setHostRestartHandler } from "./restart.mjs";

test("host.restart is refused outside the Host MCP server", () => {
  setHostRestartHandler(null);
  assert.throws(() => requestHostRestart(), (error) => error.code === "HOST_RESTART_UNAVAILABLE");
});

test("host.restart runs the server's shutdown once, after the reply", async () => {
  let calls = 0;
  setHostRestartHandler(() => { calls += 1; });
  assert.deepEqual(requestHostRestart(), { restarting: true, afterMs: 500 });
  requestHostRestart();
  assert.equal(calls, 0, "the reply goes out before the process exits");
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(calls, 1);
});
