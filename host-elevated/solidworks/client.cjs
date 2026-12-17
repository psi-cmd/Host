// A short-lived Node COM client; the interpreter lives in SLDWORKS.exe.
const fs = require("node:fs");
try {
  const request = JSON.parse(fs.readFileSync(0, "utf8"));
  const winax = require(request.winax);
  // Check the pinned process before activating; never execute on a different PID.
  process.kill(request.pid, 0);
  const sw = new winax.Object("SldWorks.Application", { activate: true });
  const pid = Number(sw.GetProcessID());
  if (pid !== request.pid) throw Error("SOLIDWORKS PID changed: " + pid);
  let runtime = sw.GetAddInObject("HostSolidWorks.RuntimeProbe2");
  if (!runtime && request.dll) {
    if (sw.GetAddInObject("SwPy.AddIn")) throw Error("Upstream SwPy is already loaded; do not embed a second CPython runtime.");
    const rc = sw.LoadAddIn(request.dll);
    if (rc !== 0) throw Error("LoadAddIn returned " + rc);
    runtime = sw.GetAddInObject("HostSolidWorks.RuntimeProbe2");
    if (!runtime) throw Error("LoadAddIn did not publish the COM runtime. Check HostSolidWorks/logs/swpy.log.");
  }
  let value;
  if (request.op === "status") value = { pid, loaded: !!runtime, version: runtime ? String(runtime.Version()) : null };
  else {
    if (!runtime) throw Error("SOLIDWORKS Python runtime not loaded; call open()");
    if (request.op === "execute") value = JSON.parse(runtime.Execute("host", request.source));
    else if (request.op === "inspect") value = JSON.parse(runtime.Inspect(request.method, JSON.stringify({ ...request.args, session: "host" })));
    else throw Error("Unknown operation " + request.op);
  }
  process.stdout.write(JSON.stringify(value));
} catch (error) {
  process.stderr.write(String(error.stack || error));
  process.exitCode = 1;
}
