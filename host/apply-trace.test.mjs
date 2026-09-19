import test from "node:test";
import assert from "node:assert/strict";
import { bangTraceArgs, bangTraceLabel, createApplyTrace, createTracedHostApi, summarizeTraceValue } from "./apply-trace.mjs";

test("trace value summary omits long strings but keeps ordinary call structure", () => {
  assert.equal(summarizeTraceValue("short"), '"short"');
  assert.equal(summarizeTraceValue("x".repeat(300)), "<string 300 chars>");
  assert.equal(
    summarizeTraceValue({ on: "windows-bash", nested: { body: "x".repeat(300) } }),
    '{"on":"windows-bash", "nested":{"body":<string 300 chars>}}',
  );
});

test("apply trace also omits oversized error messages", () => {
  const trace = createApplyTrace({ stringLimit: 32 });
  assert.match(trace.renderFailure(new Error("e".repeat(200))), /Error: <string 200 chars>/);
  assert.doesNotMatch(trace.renderFailure(new Error("e".repeat(200))), /eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee/);
});

test("apply trace reports completed, failed, and in-flight operations without replaying long payloads", async () => {
  let tick = 100;
  const trace = createApplyTrace({ now: () => tick, stringLimit: 16 });
  const ok = trace.call("host.write", ["a.txt", "x".repeat(80)], () => {
    tick += 4;
    return { bytes: 80 };
  });
  assert.deepEqual(ok, { bytes: 80 });
  const pending = trace.call("host.run", [{ on: "windows-bash" }, "sleep forever"], () => new Promise(() => {}));
  void pending;
  tick += 21;
  const text = trace.renderFailure(new Error("host apply deadline exceeded after 25ms"));
  assert.match(text, /op\[1\] host\.write\("a\.txt", <string 80 chars>\) -> ok \[4ms\]/);
  assert.match(text, /op\[2\] host\.run\(/);
  assert.match(text, /-> in_flight \[21ms\]/);
  assert.doesNotMatch(text, /xxxxxxxxxxxxxxxxxxxx/);
});

test("traced host api records actual function calls", async () => {
  const trace = createApplyTrace();
  const host = createTracedHostApi(
    {
      async write(path, body) { return { path, bytes: body.length }; },
      workspace: { set(input) { return input.cwd; } },
      ns: { untouched() { return 1; } },
    },
    trace,
  );
  await host.write("a.txt", "body");
  host.workspace.set({ on: "windows-bash", cwd: "C:/work" });
  const text = trace.renderFailure(new Error("later failure"));
  assert.match(text, /host\.write/);
  assert.match(text, /host\.workspace\.set/);
});

test("bang trace labels use stable bang ordinals and source lines", () => {
  const cell = { bangIndex: 2, headerLine: 14, operation: "write", profile: "windows-bash", path: "a.txt", payload: "body" };
  assert.equal(bangTraceLabel(cell), "bang[2]@L14 write windows-bash");
  assert.deepEqual(bangTraceArgs(cell), ["a.txt", "body"]);
});
