import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { createHostDesktopApi } from "./desktop.mjs";
import {
  createHostGuiApi,
  encodeRpc,
  HostGuiTargetError,
  setHostGuiRequestForTest,
} from "./gui.mjs";
import { closeAllHostSessions, runHostEdit } from "../runtime.mjs";

function withFakeRequest(t, fn) {
  setHostGuiRequestForTest(fn);
  t.after(() => setHostGuiRequestForTest());
}

test("GUI startup identifies the missing prerequisite and setup guide", async (t) => {
  const exists = fs.existsSync;
  t.mock.method(fs, "existsSync", (file) => {
    if (file.endsWith(path.join("umbriel", "package.json"))) return true;
    if (file.endsWith(path.join("@bun-win32", "user32", "package.json"))) return false;
    return exists(file);
  });
  await assert.rejects(createHostGuiApi().status(), (error) => {
    assert.equal(error.code, "HOST_GUI_UNAVAILABLE");
    assert.match(error.message, /docs\/agent-setup\/gui\.md/);
    assert.match(error.message, process.platform === "win32" ? /@bun-win32\/user32.*bun install/ : /Windows/);
    return true;
  });
});

test("GUI selectors preserve regular expressions from the apply VM across RPC", async (t) => {
  const foreign = vm.runInNewContext("({ title: /^Open File$/i, process: /notepad/i })");
  assert.deepEqual(encodeRpc(foreign), {
    title: { __hostRegExp: { source: "^Open File$", flags: "i" } },
    process: { __hostRegExp: { source: "notepad", flags: "i" } },
  });
  const calls = [];
  withFakeRequest(t, async (op, args) => {
    calls.push(encodeRpc(args));
    return [];
  });
  t.after(async () => closeAllHostSessions("GUI selector test done"));
  await runHostEdit("await host.gui.process(/notepad/i).windows({title: /^Open File$/}); await host.desktop.process(/notepad/i).windows({title: /^Open File$/});");
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.deepEqual(call.query.levels[0].selector, {
      title: { __hostRegExp: { source: "^Open File$", flags: "" } },
      process: { __hostRegExp: { source: "notepad", flags: "i" } },
    });
  }
});

test("host.gui window objects keep relational selectors lazy and re-query on every operation", async (t) => {
  const calls = [];
  let generation = 0;
  withFakeRequest(t, async (op, args) => {
    calls.push({ op, args });
    if (op === "window.current") {
      generation += 1;
      return { hWnd: generation === 1 ? "0x100" : "0x200", title: "Plugin", className: "PluginX", processId: 42 };
    }
    if (op === "window.matches") return [];
    throw new Error(`unexpected ${op}`);
  });

  const gui = createHostGuiApi();
  const fx = gui.process("reaper.exe").window({ title: /^FX: Track/ });
  const plugin = fx.window({ className: /^Plugin/ });

  assert.equal((await plugin.current()).hWnd, "0x100");
  assert.equal((await plugin.current()).hWnd, "0x200");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args.query.levels[0].selector.process, "reaper.exe");
  assert.equal(calls[0].args.query.levels[0].selector.title.source, "^FX: Track");
  assert.equal(calls[0].args.query.levels[1].selector.className.source, "^Plugin");
});

test("host.gui preserves ambiguous-target errors instead of choosing a match", async (t) => {
  withFakeRequest(t, async (op) => {
    if (op === "window.current") {
      throw new HostGuiTargetError("matched 2 windows; refine the selector", {
        code: "ambiguous_target",
        data: { count: 2, matches: [{ hWnd: "0x1" }, { hWnd: "0x2" }] },
      });
    }
    return [];
  });

  const target = createHostGuiApi().window({ className: "#32770" });
  await assert.rejects(
    () => target.current(),
    (error) => error.code === "GUI_AMBIGUOUS_TARGET" && error.matches.length === 2,
  );
});

test("host.gui exposes explicit UIA, posted, physical, capture, and raw mechanisms", async (t) => {
  const calls = [];
  withFakeRequest(t, async (op, args) => {
    calls.push({ op, args });
    if (op === "window.capture") return { available: true, via: args.via, data: "iVBORw0KGgo=", mimeType: "image/png" };
    return { op, args };
  });

  const win = createHostGuiApi().fromHwnd("0x1234");
  await win.uia.inspect({ maxNodes: 10 });
  await win.ui({ name: "Open" }).invoke();
  await win.post.click({ x: 10, y: 20, space: "client" });
  await win.physical.click({ x: 30, y: 40, space: "screen" });
  await win.physical.key("Control+A");
  await win.physical.type("hello");
  await win.physical.drag({ x: 1, y: 2 }, { x: 3, y: 4 });
  await win.physical.wheel({ x: 1, y: 2 }, -3, { horizontal: true });
  const capture = await win.capture({ via: "printWindow" });
  await win.raw.postMessage("WM_COMMAND", 40291, 0);

  assert.equal(capture.via, "printWindow");
  assert.deepEqual(calls.map((call) => call.op), [
    "uia.inspectWindow",
    "uia.action",
    "window.postClick",
    "window.physicalClick",
    "window.physicalKey",
    "window.physicalType",
    "window.physicalDrag",
    "window.physicalWheel",
    "window.capture",
    "window.rawPostMessage",
  ]);
});

test("host.desktop is the goal-oriented Umbriel dispatch surface", async (t) => {
  const calls = [];
  withFakeRequest(t, async (op, args) => {
    calls.push({ op, args });
    if (op === "desktop.dispatch" && args.action.action === "screenshot") {
      return { ok: true, screenshot: { available: true, via: "desktop", data: "iVBORw0KGgo=" } };
    }
    return { ok: true };
  });

  const desktop = createHostDesktopApi();
  const win = desktop.process("reaper.exe").window({ title: /^FX:/ });
  await win.click({ x: 100, y: 200 });
  await win.type("hello");
  const shot = await win.screenshot();

  assert.equal(calls[0].op, "desktop.dispatch");
  assert.deepEqual(calls[0].args.action.coordinate, [100, 200]);
  assert.equal(calls[0].args.action.space, "client");
  assert.equal(calls[0].args.options.cursorless, true);
  assert.equal(calls[1].args.action.action, "type");
  assert.equal(shot.via, "desktop");
  await win.uia.inspect({ maxNodes: 10 });
  await win.ui({ name: "Open" }).invoke();
  assert.equal(calls[3].op, "uia.inspectWindow");
  assert.equal(calls[4].op, "uia.action");
});

test("host runtime exposes gui and desktop objects without requiring explicit resolve", async (t) => {
  withFakeRequest(t, async (op, args) => {
    if (op === "window.matches") return [{ hWnd: "0xabc", title: "FX: Track 1", className: "#32770", processId: 42 }];
    if (op === "desktop.dispatch") return { ok: true, action: args.action.action };
    throw new Error(`unexpected ${op}`);
  });
  t.after(async () => closeAllHostSessions("gui test done"));

  const first = await runHostEdit(`
const fx = host.gui.process("reaper.exe").window({ title: /^FX:/ });
host.ns.fx = fx;
return { matches: await fx.matches(), stored: fx };
`);
  assert.equal(first.value.matches[0].hWnd, "0xabc");
  assert.equal(first.value.stored.hostType, "host.gui.window");

  const second = await runHostEdit(`
const high = host.desktop.process("reaper.exe").window({ title: /^FX:/ });
return { same: await host.ns.fx.matches(), high: await high.type("x") };
`, { id: first.id });
  assert.equal(second.value.same[0].hWnd, "0xabc");
  assert.equal(second.value.high.ok, true);
});
