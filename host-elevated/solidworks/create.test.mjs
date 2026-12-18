import assert from "node:assert/strict";
import test from "node:test";
import create, { profileResult, checkCodeBase, dependencyError } from "./create.mjs";
test("open identifies a missing COM client before starting SOLIDWORKS", async () => {
  const sw = create({ host: {}, cacheDir: "solidworks-test-cache" }, { winax: "solidworks-test-cache/missing-winax" });
  await assert.rejects(sw.open(), process.platform === "win32" && process.arch === "x64"
    ? { code: "HOST_SW_WINAX_MISSING", message: /HOST_SW_WINAX/ }
    : { code: "HOST_SW_PLATFORM", message: /Windows x64/ });
});
test("maps SwPy JSON value and stdout", () => {
  assert.deepEqual(profileResult({ok:true,stdout:"hello\n",result:"42",value:42}),{status:0,stdout:"hello\n",stderr:"",value:42,error:null});
  assert.equal(profileResult({ok:true,result:"<COM object>"}).value,"<COM object>");
});
test("returns a script failure without transport failure", () => {
  assert.deepEqual(profileResult({ok:false,stdout:"partial",error:"ValueError: probe"}),{status:1,stdout:"partial",stderr:"ValueError: probe",value:null,error:null});
});

test("rejects CodeBase beyond observed UTF-16 limit", () => {
  const at = "C:\\" + "x".repeat(118);
  assert.equal(checkCodeBase(at).length,129);
  assert.throws(()=>checkCodeBase(at+"x"), {code:"HOST_SW_CODEBASE_TOO_LONG"});
});
test("dependency failures retain machine-readable code and agent action", () => {
  const err=dependencyError("HOST_SW_PYTHON_MISSING","not found","Install Python");
  assert.equal(err.code,"HOST_SW_PYTHON_MISSING");
  assert.match(err.message,/Action: Install Python/);
});

test("dependency diagnostics preserve observed runtime version without requiring a particular version", () => {
  const err=dependencyError("HOST_SW_SERIALIZER","unsupported result projection",null,null,{runtimeVersion:"0.9.1"});
  assert.equal(err.details.runtimeVersion,"0.9.1");
  assert.equal(Object.hasOwn(err.details,"expectedVersion"),false);
});
test("capability exposes only the connection and exploration surface", () => {
  const sw = create({host:{}, cacheDir:"solidworks-test-cache"});
  assert.deepEqual(Object.keys(sw).sort(), ["inspect", "open", "status"]);
});
