import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { createHostDocs, readHostDoc } from "./docs.mjs";
import { listHostEnvironments } from "./environments.mjs";

test("every advertised Host topic resolves to its own document", () => {
  const names = [...readHostDoc().matchAll(/^- `host\.doc\("([^"]+)"\)`/gm)].map((match) => match[1]);
  assert.ok(names.length > 0);
  assert.equal(new Set(names).size, names.length);
  for (const name of names) {
    const doc = readHostDoc(name);
    assert.match(doc, /^# /, name);
    assert.notEqual(doc, readHostDoc(), name);
  }
  assert.equal(readHostDoc("profiles").includes("## Administrative consoles"),
    listHostEnvironments().some(row => row.on === "windows-pwsh-admin"));
  assert.match(readHostDoc("messaging"), /onMailAfterApplyOnce/);
  assert.match(readHostDoc("frida"), /Memory\.patchCode|Unavailable here/);
});

const template = fs.readFileSync(new URL("../skills/host/README.md", import.meta.url), "utf8");

function rendered(options) {
  const docs = createHostDocs(options);
  const startup = docs.render(template);
  assert.ok(startup.includes(docs.index));
  assert.ok(docs.read().includes(docs.index));
  const all = [startup, docs.read(), ...docs.topics().map(({ name }) => docs.read(name))].join("\n");
  assert.doesNotMatch(all, /\{\{[#/]?host_/);
  return { startup, all, docs };
}

test("POSIX startup, index and topic examples describe the receiving Host", () => {
  for (const [on, platform] of [["debian-bash", "linux"], ["macos-bash", "macos"]]) {
    const { startup, all, docs } = rendered({ windows: false, profiles: [
      { on, platform, via: "native", shell: "bash", arch: "arm64" },
    ] });
    assert.ok(startup.includes(`host.run({ on: "${on}" }, "pwd")`));
    assert.ok(docs.read("bang").includes(`! ${on} run r`));
    assert.match(docs.read("automation"), /host\.browser\.launch/);
    assert.match(docs.read("profiles"), /HostLink-connected profiles/);
    assert.match(docs.read("ocr"), /Unavailable/);
    assert.doesNotMatch(all, /windows-(bash|pwsh)|wsl-ubuntu|host\.(gui|desktop|ocr)\b|UAC|Get-Location|C:\/work/);
  }
});

test("Windows examples follow installed shells and native components", () => {
  const { startup, docs } = rendered({ windows: true, ocr: true, profiles: [
    { on: "windows-pwsh", shell: "pwsh" }, { on: "windows-pwsh-admin", shell: "pwsh" },
    { on: "wsl-fedora", via: "wsl", distro: "Fedora" },
  ] });
  assert.match(startup, /Get-Location/);
  assert.match(docs.read("files"), /wsl-fedora/);
  assert.match(docs.read("profiles"), /## Administrative consoles/);
  assert.match(docs.read("automation"), /host\.gui\.windows/);
  assert.match(docs.index, /host\.doc\("ocr"\)/);
  const partial = rendered({ windows: true, missingGui: "Bun", frida: false, ffmpeg: false, sharp: false, profiles: [
    { on: "windows-bash", shell: "bash" },
    { on: "windows-pwsh", available: false, reason: "missing pwsh", hint: "Install PowerShell." },
  ] });
  assert.match(partial.startup, /missing pwsh/);
  assert.match(partial.startup, /missing Bun/);
  assert.match(partial.startup, /FFmpeg missing/);
  assert.match(partial.startup, /missing sharp/);
  assert.doesNotMatch(partial.docs.index, /frida|ocr/);
  assert.match(partial.startup, /! windows-bash run r/);
  assert.doesNotMatch(partial.all, /! windows-pwsh|host\.gui\.windows|Get-Location|UAC/);
});

test("a shell-less Host advertises discovery without inventing an example target", () => {
  const { startup, all } = rendered({ windows: false, profiles: [] });
  assert.match(startup, /No built-in command shell/);
  assert.doesNotMatch(all, /host\.run\(\{ on: "|! undefined|on: "undefined"/);
});

test("Host topics reject unknown names, paths, and non-string inputs", () => {
  for (const topic of ["", "unknown", "../secrets.env", "constructor", "__proto__", null, {}, ["runtime"]]) {
    assert.throws(() => readHostDoc(topic), (error) => {
      assert.equal(error.code, "HOST_DOC_TOPIC_UNKNOWN");
      assert.ok(error.details.topics.includes("runtime"));
      return true;
    });
  }
});
