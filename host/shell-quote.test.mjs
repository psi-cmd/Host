import assert from "node:assert/strict";
import test from "node:test";
import { encodePowerShellCommand, psSingleQuote, shSingleQuote } from "./shell-quote.mjs";

test("shSingleQuote wraps and escapes embedded single quotes", () => {
  assert.equal(shSingleQuote("plain"), "'plain'");
  assert.equal(shSingleQuote("it's"), `'it'"'"'s'`);
  assert.equal(shSingleQuote(""), "''");
  assert.equal(shSingleQuote("$HOME `x` \\n"), "'$HOME `x` \\n'");
  assert.equal(shSingleQuote(42), "'42'");
});

test("psSingleQuote doubles embedded single quotes", () => {
  assert.equal(psSingleQuote("C:\\Program Files"), "'C:\\Program Files'");
  assert.equal(psSingleQuote("it's"), "'it''s'");
  assert.equal(psSingleQuote("$env:PATH"), "'$env:PATH'");
});

test("encodePowerShellCommand produces UTF-16LE base64", () => {
  const encoded = encodePowerShellCommand("Write-Output 'é'");
  assert.equal(Buffer.from(encoded, "base64").toString("utf16le"), "Write-Output 'é'");
});
