import assert from "node:assert/strict";
import fs from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import test from "node:test";
import { DEFAULT_HOST_ELEVATED_DIR, importElevatedFactory } from "#host/elevated/loader.mjs";
import { normalizeRequirement } from "#host/elevated/requires.mjs";

const REPO_ROOT = path.resolve(DEFAULT_HOST_ELEVATED_DIR, "..");
const ROOT_PACKAGE = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
const DECLARED = new Set(Object.keys({ ...ROOT_PACKAGE.dependencies, ...ROOT_PACKAGE.optionalDependencies }));

function packageNameOf(specifier) {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

function sourceFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) return [];
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(mjs|js|cjs)$/.test(entry.name) && !/\.test\./.test(entry.name) ? [full] : [];
  });
}

// Packages a capability can import: the root package.json, or a package.json
// in the capability's own folder.
function declaredFor(dir) {
  const own = path.join(dir, "package.json");
  if (!fs.existsSync(own)) return DECLARED;
  const pkg = JSON.parse(fs.readFileSync(own, "utf8"));
  return new Set([...DECLARED, ...Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })]);
}

// Every capability folder in this checkout, whichever set it is.
const CAPABILITIES = fs.readdirSync(DEFAULT_HOST_ELEVATED_DIR, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(DEFAULT_HOST_ELEVATED_DIR, entry.name, "meta.json")))
  .map((entry) => entry.name);

test("the capability library is not empty", () => {
  assert.ok(CAPABILITIES.length > 0);
});

for (const name of CAPABILITIES) {
  test(`${name}: meta.json, doc.md and an importable Host ESM factory`, async () => {
    const dir = path.join(DEFAULT_HOST_ELEVATED_DIR, name);
    const meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));
    assert.equal(meta.name, name);
    assert.equal(typeof meta.summary, "string");
    assert.ok(fs.existsSync(path.join(dir, "doc.md")), "doc.md");
    for (const entry of meta.requires ?? []) normalizeRequirement(entry);
    const factory = await importElevatedFactory(path.join(dir, "create.mjs"));
    assert.equal(typeof factory, "function");
  });
}

// Bare imports may also resolve from the global npm folder (for capabilities an
// agent registers at runtime), which hides missing declarations on this
// machine. Tracked capabilities must declare every package they import.
for (const name of CAPABILITIES) {
  test(`${name}: every imported npm package is declared`, () => {
    const dir = path.join(DEFAULT_HOST_ELEVATED_DIR, name);
    const declared = declaredFor(dir);
    const undeclared = new Set();
    for (const file of sourceFiles(dir)) {
      const source = fs.readFileSync(file, "utf8");
      for (const match of source.matchAll(/(?:^\s*import[^'"]*?from\s*|import\(\s*|require\(\s*)["']([^"'./#][^"']*)["']/gm)) {
        const spec = match[1];
        if (isBuiltin(spec) || /^[a-z][a-z0-9+.-]*:/i.test(spec)) continue;
        const pkg = packageNameOf(spec);
        if (!declared.has(pkg)) undeclared.add(`${pkg} (${path.relative(dir, file)})`);
      }
    }
    assert.deepEqual([...undeclared], []);
  });
}

