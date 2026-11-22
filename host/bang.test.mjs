import assert from "node:assert/strict";
import test from "node:test";
import { BangSyntaxError, transformBangCells } from "./bang.mjs";

function physicalLines(source) {
  return String(source).split("\n").length;
}

test("multiple bang cells interleave with JavaScript and keep payloads outside transformed source", () => {
  const source = [
    "const before = 1;",
    "! windows-bash run shot",
    "printf '%s\\n' `date` ${HOME} $(pwd)",
    "! <EOF>",
    "const middle = shot.status;",
    "! windows-pwsh write folder with spaces/a.txt",
    "'single' \"double\" `tick` ${literal} C:\\Temp\\x",
    "! <EOF>",
    "return middle;",
  ].join("\n");
  const parsed = transformBangCells(source);

  assert.equal(parsed.source, source);
  assert.equal(parsed.cells.length, 2);
  assert.deepEqual(parsed.apis, ["run", "write"]);
  assert.equal(parsed.cells[0].payload, "printf '%s\\n' `date` ${HOME} $(pwd)\n");
  assert.equal(parsed.cells[1].path, "folder with spaces/a.txt");
  assert.equal(parsed.cells[1].payload, "'single' \"double\" `tick` ${literal} C:\\Temp\\x\n");
  assert.doesNotMatch(parsed.transformedSource, /printf|single|double|literal|Temp/);
  assert.equal(physicalLines(parsed.transformedSource), physicalLines(source));
  assert.match(parsed.transformedSource, /const middle = shot\.status/);
});

test("longer outer markers preserve inner host source exactly without recursive parsing", () => {
  const source = [
    "!!! host-b host_apply b",
    "const inB = true;",
    "!! host-c host_apply c",
    "! windows-bash run r",
    "printf 'nested'",
    "! <EOF>",
    "return r.stdout;",
    "!! <EOF>",
    "return c.value;",
    "!!! <EOF>",
    "return b.value;",
  ].join("\n");
  const parsed = transformBangCells(source);
  assert.equal(parsed.cells.length, 1);
  assert.equal(parsed.cells[0].operation, "host_apply");
  assert.equal(parsed.cells[0].profile, "host-b");
  assert.equal(parsed.cells[0].target, "b");
  assert.equal(parsed.cells[0].payload, source.slice(source.indexOf("\n") + 1, source.indexOf("!!! <EOF>")));
  assert.doesNotMatch(parsed.transformedSource, /printf|inB|host-c/);
  const next = transformBangCells(parsed.cells[0].payload);
  assert.equal(next.cells.length, 1);
  assert.equal(next.cells[0].profile, "host-c");
  assert.equal(transformBangCells(next.cells[0].payload).cells[0].operation, "run");
});

test("n-mark terminators match exactly and are valid for ordinary raw writes", () => {
  const source = "!! windows-bash write out.txt\n! <EOF>\n! windows-bash run x\ninner\n! <EOF>\n!! <EOF>\nreturn 1;";
  const parsed = transformBangCells(source);
  assert.equal(parsed.cells.length, 1);
  assert.equal(parsed.cells[0].payload, "! <EOF>\n! windows-bash run x\ninner\n! <EOF>\n");
  assert.throws(() => transformBangCells("!! host-b host_apply r\ncode\n! <EOF>"), /missing !! <EOF>/);
  assert.throws(() => transformBangCells("!! <EOF>"), /unexpected !! <EOF>/);
});

test("LF and CRLF payloads plus the newline before EOF are exact", () => {
  const lf = transformBangCells("! windows-bash run out\none\ntwo\n! <EOF>\nreturn out;");
  assert.equal(lf.cells[0].payload, "one\ntwo\n");
  assert.equal(lf.transformedSource.split("\n").length, 5);

  const crlf = transformBangCells("! windows-pwsh write C:\\A B\\x.txt\r\none\r\ntwo\r\n! <EOF>");
  assert.equal(crlf.cells[0].payload, "one\r\ntwo\r\n");
  assert.equal(crlf.cells[0].path, "C:\\A B\\x.txt");
  assert.equal((crlf.transformedSource.match(/\r\n/g) || []).length, 3);
  assert.equal(crlf.transformedSource.includes("\none"), false);
});

test("run target is optional when the caller wants only side effects", () => {
  const parsed = transformBangCells("! windows-bash run\nprintf side-effect\\n\n! <EOF>\nreturn true;");
  assert.equal(parsed.cells.length, 1);
  assert.equal(parsed.cells[0].operation, "run");
  assert.equal(parsed.cells[0].target, null);
  assert.match(parsed.transformedSource, /await __hostBangDispatcher0\.run\(0\)/);
  assert.doesNotMatch(parsed.transformedSource, /= await __hostBangDispatcher0\.run/);
});

test("console full and shorthand headers can bind command results", () => {
  const parsed = transformBangCells(
    "! windows-bash console host.ns.dev first\npwd\n! <EOF>\n! host.ns.dev second\nls\n! <EOF>",
  );
  assert.deepEqual(
    parsed.cells.map(({ operation, profile, target, resultTarget, shorthand }) => ({
      operation,
      profile,
      target,
      resultTarget,
      shorthand,
    })),
    [
      {
        operation: "console",
        profile: "windows-bash",
        target: "host.ns.dev",
        resultTarget: "first",
        shorthand: false,
      },
      {
        operation: "console",
        profile: null,
        target: "host.ns.dev",
        resultTarget: "second",
        shorthand: true,
      },
    ],
  );
  assert.deepEqual(parsed.apis, ["ns"]);
  assert.match(parsed.transformedSource, /first = await __hostBangDispatcher0\.console\(0/);
  assert.match(parsed.transformedSource, /second = await __hostBangDispatcher0\.console\(1/);
});

test("console result target is optional and cannot replace the console handle", () => {
  const parsed = transformBangCells("! host.ns.dev\npwd\n! <EOF>");
  assert.equal(parsed.cells[0].resultTarget, null);
  assert.throws(
    () => transformBangCells("! host.ns.dev host.ns.dev\npwd\n! <EOF>"),
    /result target must differ/,
  );
  assert.throws(
    () => transformBangCells("! windows-bash console dev dev\npwd\n! <EOF>"),
    /result target must differ/,
  );
});

test("bang accepts dynamic profile names without knowing their implementation", () => {
  const parsed = transformBangCells(
    "! lab-gpu run result\nprintf gpu\n! <EOF>\n! serial-board console host.ns.board\nstatus\n! <EOF>",
  );
  assert.equal(parsed.cells[0].profile, "lab-gpu");
  assert.equal(parsed.cells[1].profile, "serial-board");
});

test("!flag remains JavaScript while first-column ! space is reserved", () => {
  const unchanged = "const value = !flag;\nreturn value;";
  assert.equal(transformBangCells(unchanged).transformedSource, unchanged);
  assert.throws(() => transformBangCells("! unknown target\nx\n! <EOF>"), BangSyntaxError);
});

test("first-column control lines are reserved before comment or template lexing", () => {
  const comment = transformBangCells("/*\n! windows-bash run out\necho comment\n! <EOF>\n*/");
  const template = transformBangCells("const text = `\n! windows-bash run out\necho template\n! <EOF>\n`;\n");
  assert.equal(comment.cells.length, 1);
  assert.equal(comment.cells[0].payload, "echo comment\n");
  assert.equal(template.cells.length, 1);
  assert.equal(template.cells[0].payload, "echo template\n");
});

test("bang syntax failures report the header line", () => {
  const cases = [
    ["const x = 1;\n! windows-bash run out\necho x", 2, /missing ! <EOF>/],
    ["! <EOF>", 1, /unexpected ! <EOF>/],
    ["! windows-bash shell out\necho x\n! <EOF>", 1, /unknown operation "shell"/],
    ["! windows-bash run bad.target\necho x\n! <EOF>", 1, /invalid target/],
    ["! windows-bash run await\necho x\n! <EOF>", 1, /invalid target/],
    ["! windows-bash patch file.txt\n\*\n! <EOF>", 1, /does not accept a path or target/],
    ["! windows-bash write\nbody\n! <EOF>", 1, /write requires a path/],
    ["! Bad_Profile run out\necho x\n! <EOF>", 1, /invalid profile/],
  ];
  for (const [source, line, message] of cases) {
    assert.throws(
      () => transformBangCells(source),
      (error) => error instanceof BangSyntaxError && error.headerLine === line && message.test(error.message),
    );
  }
});

test("missing EOF encourages one full-payload retry before chunking", () => {
  assert.throws(
    () => transformBangCells("! windows-bash write a.txt\nlarge payload that ended early"),
    /retry the same full cell once before splitting it/,
  );
});

test("bang syntax failures and parsed cells keep stable bang ordinals", () => {
  const parsed = transformBangCells(
    "! windows-bash run a\necho one\n! <EOF>\n! windows-bash write a.txt\nbody\n! <EOF>",
  );
  assert.equal(parsed.cells[0].bangIndex, 1);
  assert.equal(parsed.cells[1].bangIndex, 2);

  assert.throws(
    () => transformBangCells("! windows-bash run a\necho one\n! <EOF>\n! windows-bash write a.txt\nbody"),
    (error) =>
      error instanceof BangSyntaxError
      && error.headerLine === 4
      && error.bangIndex === 2
      && /bang\[2\]@L4/.test(error.message),
  );
  assert.throws(
    () => transformBangCells("! windows-bash run a\necho one\n! <EOF>\n! <EOF>"),
    (error) => error instanceof BangSyntaxError && error.headerLine === 4 && error.bangIndex === 2,
  );
});

test("dispatcher identifier avoids user source collisions", () => {
  const parsed = transformBangCells(
    "const __hostBangDispatcher0 = 1;\n! windows-bash run out\necho ok\n! <EOF>",
  );
  assert.equal(parsed.dispatcherName, "__hostBangDispatcher1");
  assert.match(parsed.transformedSource, /__hostBangDispatcher1\.run\(0\)/);
});

test("a transformed console cell remains one statement in an if/else", () => {
  const parsed = transformBangCells(
    "if (condition)\n! windows-bash console dev\npwd\n! <EOF>\nelse\nreturn false;",
  );
  assert.match(parsed.transformedSource, /if \(condition\)\n\{ if \(typeof dev/);
  assert.doesNotThrow(() => new Function(parsed.dispatcherName, `return async () => {\n${parsed.transformedSource}\n};`));
});

test("invalid bang targets suggest the likely fix", () => {
  assert.throws(() => transformBangCells("! windows-bash run clean-guard\necho x\n! <EOF>"), /e\.g\. "cleanGuard"/);
  assert.throws(() => transformBangCells("! windows-bash run windows-bash\necho x\n! <EOF>"), /profile name belongs only in the full form/);
  assert.throws(() => transformBangCells("! host.ns.dev windows-bash\necho x\n! <EOF>"), /to reuse a console write ! <console-target> \[result-target\]/);
});
