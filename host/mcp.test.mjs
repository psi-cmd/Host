import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  bangHintForFailure,
  buildHostReadmeFirstManual,
  createJsShellMcpServer,
  handleHostEvalTool,
  handleHostMediaTool,
  resolveHostMediaMode,
  resolveReadmeFirst,
} from "./mcp.mjs";
import { clearHostMedia } from "./media-store.mjs";
import { readHostDoc } from "./docs.mjs";
import { closeAllHostSessions, runHostEdit } from "./runtime.mjs";

function runInlineModule(source) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("Host stdio startup fails when its HostLink port is occupied", async (t) => {
  const occupied = net.createServer();
  await new Promise((resolve) => occupied.listen(0, "127.0.0.1", resolve));
  t.after(() => occupied.close());

  const child = spawn(process.execPath, [fileURLToPath(new URL("./mcp.mjs", import.meta.url))], {
    env: { ...process.env, HOST_LINK_HTTP_PORT: String(occupied.address().port) },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const exitCode = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("Host stayed alive after HostLink failed to bind"));
    }, 5_000);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => { clearTimeout(timer); resolve(code); });
  });
  assert.equal(exitCode, 1);
  assert.match(stderr, /host-link-startup: Error: listen EADDRINUSE/);
});

const README_FIXTURE = `# Host fixture

## Pinned invariants

- keep the flow id
- each apply is fresh JS

## Detailed syntax

detail-a
`;

const PNG_1X1_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

test("media handle mode is opt-in and registers media only when enabled", async () => {
  assert.equal(resolveHostMediaMode({ env: {}, argv: [] }), "inline");
  assert.equal(resolveHostMediaMode({ env: { HOST_MEDIA_MODE: "handle" }, argv: [] }), "handle");
  assert.equal(resolveHostMediaMode({ env: {}, argv: ["--media-handles"] }), "handle");

  const inline = createJsShellMcpServer({ mediaMode: "inline" });
  const handle = createJsShellMcpServer({ mediaMode: "handle" });
  try {
    assert.deepEqual(Object.keys(inline._registeredTools), ["README_FIRST", "host_eval"]);
    assert.deepEqual(Object.keys(handle._registeredTools), ["README_FIRST", "host_eval", "media"]);
  } finally {
    await inline.close().catch(() => {});
    await handle.close().catch(() => {});
  }
});

test("media handle mode returns ids and media(ids) restores media blocks in order", async () => {
  clearHostMedia();
  try {
    const bytes = [...Buffer.from(PNG_1X1_B64, "base64")];
    const apply = await handleHostEvalTool(
      {
        code: `
const bytes = Uint8Array.from(${JSON.stringify(bytes)});
return {
  first: await host.observe.image(bytes),
  second: await host.observe.image(bytes),
};
`,
      },
      { mediaMode: "handle" },
    );
    assert.equal(apply.content.length, 1);
    const payload = JSON.parse(apply.content[0].text);
    assert.match(payload.value.first.id, /^m_[A-Za-z0-9_-]{11}$/);
    assert.match(payload.value.second.id, /^m_[A-Za-z0-9_-]{11}$/);
    assert.notEqual(payload.value.first.id, payload.value.second.id);
    assert.deepEqual(
      payload.observe.map((item) => item.id),
      [payload.value.first.id, payload.value.second.id],
    );

    const media = await handleHostMediaTool({ ids: [payload.value.second.id, payload.value.first.id] });
    assert.equal(media.content.length, 2);
    assert.equal(media.content[0].type, "image");
    assert.equal(media.content[0].mimeType, "image/png");
    assert.equal(media.content[0].data, PNG_1X1_B64);
    assert.equal(media.content[1].type, "image");
    assert.equal(media.content[1].mimeType, "image/png");
    assert.equal(media.content[1].data, PNG_1X1_B64);

    const invalid = await handleHostMediaTool({ ids: [payload.value.first.id, "m_missing"] });
    assert.equal(invalid.isError, true);
    assert.equal(invalid.content.length, 1);
    assert.equal(invalid.content[0].type, "text");
    assert.match(invalid.content[0].text, /Unknown or expired Host media id/);
  } finally {
    clearHostMedia();
    await closeAllHostSessions("test done");
  }
});

test("README_FIRST returns full text once per flow per effective manual hash", () => {
  const first = resolveReadmeFirst({ manualText: README_FIXTURE });
  assert.match(first.id, /^h[0-9a-f]{8}$/);
  assert.equal(first.full, true);
  assert.match(first.text, /detail-a/);

  const same = resolveReadmeFirst({ id: first.id, manualText: README_FIXTURE });
  assert.equal(same.full, false);
  assert.match(same.text, /pinned invariants only/);
  assert.match(same.text, /keep the flow id/);
  assert.doesNotMatch(same.text, /Detailed syntax|detail-a/);

  const changedManual = README_FIXTURE.replace("detail-a", "detail-b");
  const changed = resolveReadmeFirst({ id: first.id, manualText: changedManual });
  assert.equal(changed.full, true);
  assert.match(changed.text, /detail-b/);

  const changedAgain = resolveReadmeFirst({ id: first.id, manualText: changedManual });
  assert.equal(changedAgain.full, false);

  const otherFlow = resolveReadmeFirst({ id: "hreadme02", manualText: changedManual });
  assert.equal(otherFlow.full, true);
});

test("catalog changes update default startup and opted-in realm manuals and receipts", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "host-doc-catalog-"));
  const previous = process.env.HOST_ELEVATED_DIR;
  process.env.HOST_ELEVATED_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.HOST_ELEVATED_DIR;
    else process.env.HOST_ELEVATED_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(root, "fixture"));
  const metaFile = path.join(root, "fixture", "meta.json");
  const writeMeta = (usageLine) => fs.writeFileSync(metaFile, JSON.stringify({ name: "fixture", usageLine }));
  writeMeta("catalog version one");
  const realmFile = path.join(root, "realm.md");
  fs.writeFileSync(realmFile, README_FIXTURE + "\n{{elevated_catalog:fixture}}\n");
  const realm = { readme: realmFile };
  const startup = resolveReadmeFirst({ manualText: buildHostReadmeFirstManual() });
  const realmStartup = resolveReadmeFirst({ manualText: buildHostReadmeFirstManual(realm) });
  assert.match(startup.text, /catalog version one/);
  assert.match(realmStartup.text, /catalog version one/);
  assert.equal(resolveReadmeFirst({ id: startup.id, manualText: buildHostReadmeFirstManual() }).full, false);
  writeMeta("catalog version two");
  const changedStartup = resolveReadmeFirst({ id: startup.id, manualText: buildHostReadmeFirstManual() });
  assert.equal(changedStartup.full, true);
  assert.match(changedStartup.text, /catalog version two/);
  assert.doesNotMatch(changedStartup.text, /catalog version one/);
  const changedRealm = resolveReadmeFirst({ id: realmStartup.id, manualText: buildHostReadmeFirstManual(realm) });
  assert.equal(changedRealm.full, true);
  assert.match(changedRealm.text, /catalog version two/);
});

test("startup exposes every core topic directly without inlining detailed contracts", () => {
  const manual = buildHostReadmeFirstManual();
  const topics = [...readHostDoc().matchAll(/^- `host\.doc\("([^"]+)"\)`/gm)].map((match) => match[1]);
  assert.ok(topics.length > 0);
  for (const topic of topics) assert.ok(manual.includes(`host.doc("${topic}")`), topic);
  assert.doesNotMatch(manual, /Memory\.patchCode|HOST_TASK_STALE_MS|onMailAfterApplyOnce/);
});

test("current Host flow can invalidate its README receipt for conversation handoff", async () => {
  const first = resolveReadmeFirst({ id: "hreadme-handoff", manualText: README_FIXTURE });
  assert.equal(first.full, true);
  const same = resolveReadmeFirst({ id: first.id, manualText: README_FIXTURE });
  assert.equal(same.full, false);
  const invalidated = await runHostEdit("return host._invalidateReadmeReceipt();", { id: first.id });
  assert.equal(invalidated.value.id, first.id);
  assert.equal(invalidated.value.invalidated, true);
  const successor = resolveReadmeFirst({ id: first.id, manualText: README_FIXTURE });
  assert.equal(successor.full, true);
  assert.match(successor.text, /detail-a/);
});

test("id-less host_apply allocation does not create a README receipt", async () => {
  try {
    const apply = await runHostEdit("return host.id;");
    const readme = resolveReadmeFirst({ id: apply.id, manualText: README_FIXTURE });
    assert.equal(readme.full, true);
    assert.match(readme.text, /detail-a/);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("bang hint is suggested only for escaping-like embedded shell failures", () => {
  const badEmbeddedShell = `const r = await host.run({ on: "windows-bash" }, "python -c "print('x')"");`;
  assert.match(
    bangHintForFailure(badEmbeddedShell, new SyntaxError("missing ) after argument list")),
    /raw bang cell/,
  );

  assert.equal(
    bangHintForFailure("const answer = ;", new SyntaxError("Unexpected token ';'")),
    null,
  );

  const alreadyBang = `! windows-bash run r\nprintf '%s\\n' "a'b"\n! <EOF>\nreturn r;`;
  assert.match(
    bangHintForFailure(alreadyBang, Object.assign(new SyntaxError("bad bang header"), { name: "BangSyntaxError" })),
    /protocol\/framing error/i,
  );

  const missingEof = `! windows-bash run r\nprintf ok\n`;
  const missingEofHint = bangHintForFailure(
    missingEof,
    Object.assign(new SyntaxError("bang syntax at line 1: missing ! <EOF>"), { name: "BangSyntaxError" }),
  );
  assert.match(missingEofHint, /reissue the same cell unchanged/i);
  assert.match(missingEofHint, /append `! <EOF>`/);

  const badConsole = `await host.ns.console.run({ on: "windows-bash" }, "printf "x\\n"");`;
  assert.match(
    bangHintForFailure(badConsole, new SyntaxError("missing ) after argument list")),
    /run\|console/,
  );

  assert.equal(
    bangHintForFailure(`await unrelated.run("x");`, new SyntaxError("Unexpected token ';'")),
    null,
  );
});

test("host eval returns a dedicated hint when a raw bang cell is missing EOF", async () => {
  const result = await handleHostEvalTool({
    code: "! windows-bash run r\nprintf ok\n",
  });
  assert.equal(result.isError, true);
  const payload = JSON.parse(result.content[0].text);
  assert.match(payload.error, /missing ! <EOF>/);
  assert.match(payload.hint, /reissue the same cell unchanged/i);
  assert.match(payload.hint, /append `! <EOF>`/);
  assert.match(payload.traceback, /bang\[1\]@L1 syntax/);
  assert.match(payload.traceback, /missing ! <EOF>/);
});

test("host eval failure traceback distinguishes a completed write from a later failing operation", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "host-traceback-"));
  const file = path.join(directory, "written.txt").replace(/\\/g, "/");
  try {
    const result = await handleHostEvalTool({
      code: `await host.write(${JSON.stringify(file)}, ${JSON.stringify("x".repeat(400))}); throw new Error("later boom");`,
    });
    assert.equal(result.isError, true);
    const payload = JSON.parse(result.content[0].text);
    assert.match(payload.traceback, /host\.write/);
    assert.match(payload.traceback, /<string 400 chars>/);
    assert.match(payload.traceback, /-> ok/);
    assert.match(payload.traceback, /later boom/);
    assert.equal(fs.readFileSync(file, "utf8").length, 400);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("raw bang patch failures return the exact hunk diagnosis and bang referent", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "host-bang-patch-trace-"));
  const normalized = directory.replace(/\\/g, "/");
  fs.writeFileSync(path.join(directory, "a.txt"), "actual\n", "utf8");
  try {
    const result = await handleHostEvalTool({
      code: `host.workspace.set({on:"windows-bash", cwd:${JSON.stringify(normalized)}});
! windows-bash patch
*** Begin Patch
*** Update File: a.txt
@@
-expected
+changed
*** End Patch
! <EOF>`,
    });
    assert.equal(result.isError, true);
    const payload = JSON.parse(result.content[0].text);
    assert.equal(payload.code, "PATCH_NO_HUNK_MATCH");
    assert.doesNotMatch(payload.error, /^PATCH_NO_HUNK_MATCH:/, "the code lives in payload.code, not in the message");
    assert.match(payload.error, /found 0 matches/);
    assert.match(payload.traceback, /bang\[1\]@L2 patch windows-bash/);
    assert.match(payload.traceback, /PATCH_NO_HUNK_MATCH/);
    assert.equal(fs.readFileSync(path.join(directory, "a.txt"), "utf8"), "actual\n");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("bang write hint is suggested for escaping-like inline file bodies", () => {
  const badWrite = `await host.write("a.txt", "line "quoted"\\n");`;
  assert.match(
    bangHintForFailure(badWrite, new SyntaxError("missing ) after argument list")),
    /raw bang write cell/,
  );

  assert.equal(
    bangHintForFailure(`await host.write("a.txt", body);`, new Error("permission denied")),
    null,
  );

  const mixed = `! windows-bash run r\nprintf ok\n! <EOF>\nawait host.write("a.txt", "bad "quote"");`;
  assert.match(
    bangHintForFailure(mixed, new SyntaxError("missing ) after argument list")),
    /raw bang write cell/,
  );
});

test("bang patch hint is suggested only when a V4A payload is lost to JavaScript escaping", () => {
  const badEmbeddedPatch = `await host.patch(\`*** Begin Patch\n*** Update File: a.txt\n@@\n- before\n+ ${"${value}"}\n*** End Patch\`);`;
  assert.match(
    bangHintForFailure(badEmbeddedPatch, new SyntaxError("Invalid or unexpected token")),
    /raw bang patch cell/,
  );

  assert.equal(
    bangHintForFailure(
      `await host.patch(patch);`,
      new Error("V4A update failed: hunk context did not match"),
    ),
    null,
  );

  const inlineHunkMismatch = `await host.patch(\`*** Begin Patch\n*** Update File: a.txt\n@@\n-before\\path\n+after\\path\n*** End Patch\`);`;
  assert.match(
    bangHintForFailure(inlineHunkMismatch, new Error("V4A update failed: hunk context did not match")),
    /may be genuine context drift/,
  );
  assert.match(
    bangHintForFailure(inlineHunkMismatch, new Error("V4A update failed: hunk context did not match")),
    /Inspect the exact patch payload/,
  );

  const alreadyBangPatch = `! windows-bash patch\n*** Begin Patch\n*** Add File: a.txt\n+x\n*** End Patch\n! <EOF>`;
  assert.match(
    bangHintForFailure(
      alreadyBangPatch.slice(0, -"! <EOF>".length),
      Object.assign(new SyntaxError("missing ! <EOF>"), { name: "BangSyntaxError" }),
    ),
    /reissue the same cell unchanged/i,
  );
});

test("stdio process guards keep Node alive after unhandledRejection", async () => {
  const mcpUrl = pathToFileURL(fileURLToPath(new URL("./mcp.mjs", import.meta.url))).href;
  const result = await runInlineModule(`
import { installHostMcpProcessGuards } from ${JSON.stringify(mcpUrl)};
installHostMcpProcessGuards();
Promise.reject(new Error("launch-timeout-fixture"));
await new Promise((resolve) => setTimeout(resolve, 80));
process.stdout.write("survived");
process.exit(0);
`);
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "survived");
  assert.match(result.stderr, /unhandledRejection: Error: launch-timeout-fixture/);
});
