import assert from "node:assert/strict";
import test from "node:test";
import { createDashRangeReader } from "./dash-range.mjs";

const primary = "https://primary.example/video";
const backup = "https://backup.example/video";
const other = "https://other.example/video";
function response(start, end, size = 100) {
  return new Response(new Uint8Array(end - start + 1), {
    status: 206, headers: { "content-range": "bytes " + start + "-" + end + "/" + size },
  });
}
function bounds(init) {
  return init.headers.range.slice(6).split("-").map(Number);
}

test("initial race cancels slow primary and reuses the successful backup", async () => {
  const calls = [];
  let aborted = false;
  const reader = createDashRangeReader({ baseUrl: primary, backup_url: [backup, backup] }, {
    fetchFn: async (url, init) => {
      calls.push(url);
      if (url === primary) return new Promise((resolve, reject) => {
        init.signal.addEventListener("abort", () => { aborted = true; reject(init.signal.reason); }, { once: true });
      });
      return response(...bounds(init));
    },
  });
  assert.equal((await reader.read(0, 9)).length, 10);
  assert.equal(aborted, true);
  assert.equal(await reader.getSize(), 100);
  await reader.read(10, 19);
  assert.deepEqual(calls, [primary, backup, backup]);
});

test("later body failure falls back and subsequent reads reuse new winner", async () => {
  const calls = [];
  let fail = false;
  const reader = createDashRangeReader({ base_url: primary, backupUrl: [backup, other] }, {
    fetchFn: async (url, init) => {
      calls.push(url);
      if (url !== primary && !fail) throw new Error("unavailable");
      if (url === primary && fail) {
        const r = response(...bounds(init));
        r.arrayBuffer = async () => { throw new Error("connection reset"); };
        return r;
      }
      if (url === other) return new Response(null, { status: 503 });
      return response(...bounds(init));
    },
  });
  await reader.read(0, 9);
  fail = true;
  await reader.read(10, 19);
  await reader.read(20, 29);
  assert.deepEqual(calls, [primary, backup, other, primary, backup, other, backup]);
});

test("invalid ranges and all-CDN failures retain diagnostics", async () => {
  const reader = createDashRangeReader({ baseUrl: primary, backupUrl: [backup] }, {
    fetchFn: async url => {
      if (url === primary) throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect timeout"), { code: "UND_ERR_CONNECT_TIMEOUT" }) });
      return response(1, 10);
    },
  });
  await assert.rejects(reader.read(0, 9), error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 2);
    assert.match(error.message, /primary\.example.*UND_ERR_CONNECT_TIMEOUT/);
    assert.match(error.message, /backup\.example.*invalid media Range response/);
    return true;
  });
});

test("rejects changed representation size and truncated range data", async () => {
  const reader = createDashRangeReader({ baseUrl: primary, backupUrl: [backup] }, {
    fetchFn: async (url, init) => {
      const [start, end] = bounds(init);
      if (start === 0) return response(start, end);
      if (url === primary) return response(start, end, 101);
      return new Response(new Uint8Array(1), { status: 206, headers: { "content-range": "bytes 10-19/100" } });
    },
  });
  await reader.read(0, 9);
  await assert.rejects(reader.read(10, 19), /invalid media Range response.*incomplete media Range body/);
});
