const TARGET_RE = /^(?:[A-Za-z_$][A-Za-z0-9_$]*|host\.ns\.[A-Za-z_$][A-Za-z0-9_$]*)$/;
const PROFILE_RE = /^[a-z][a-z0-9-]*$/;
const OPERATIONS = new Set(["run", "console", "write", "patch", "readme", "host_apply"]);
const RESERVED_BARE_TARGETS = new Set([
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "let",
  "new",
  "null",
  "return",
  "static",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);

export class BangSyntaxError extends SyntaxError {
  constructor(message, headerLine, bangIndex = null) {
    const referent = bangIndex == null ? "" : ` [bang[${Number(bangIndex)}]@L${headerLine}]`;
    super(`bang syntax at line ${headerLine}: ${message}${referent}`);
    this.name = "BangSyntaxError";
    this.headerLine = headerLine;
    this.bangIndex = bangIndex == null ? null : Number(bangIndex);
    this.detail = String(message);
  }

  setBangIndex(bangIndex) {
    this.bangIndex = Number(bangIndex);
    this.message = `bang syntax at line ${this.headerLine}: ${this.detail} [bang[${this.bangIndex}]@L${this.headerLine}]`;
    return this;
  }
}

function sourceLines(source) {
  const lines = [];
  let start = 0;
  let number = 1;
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] !== "\n") continue;
    const contentEnd = index > start && source[index - 1] === "\r" ? index - 1 : index;
    lines.push({
      number,
      start,
      end: index + 1,
      text: source.slice(start, contentEnd),
      eol: source.slice(contentEnd, index + 1),
    });
    start = index + 1;
    number += 1;
  }
  if (start < source.length) {
    lines.push({ number, start, end: source.length, text: source.slice(start), eol: "" });
  }
  return lines;
}

function invalid(line, message) {
  throw new BangSyntaxError(message, line.number);
}

function requireTarget(line, target) {
  if (!TARGET_RE.test(target) || (!target.startsWith("host.ns.") && RESERVED_BARE_TARGETS.has(target))) {
    let hint = "";
    if (/^(?:windows-|wsl-)/.test(target)) {
      hint = "; a profile name belongs only in the full form ! <profile> run|console <target>";
    } else if (/^[A-Za-z_$][\w$-]*$/.test(target) && target.includes("-")) {
      hint = `; targets are JavaScript identifiers, e.g. ${JSON.stringify(target.replace(/-+([A-Za-z0-9])/g, (_, c) => c.toUpperCase()))}`;
    }
    invalid(line, `invalid target ${JSON.stringify(target)}; expected an identifier or host.ns.<identifier>${hint}`);
  }
  return target;
}

function parseHeader(line, marker) {
  if (line.text === `${marker} <EOF>`) invalid(line, `unexpected ${marker} <EOF>`);
  const body = line.text.slice(marker.length + 1);
  if (!body) invalid(line, "empty bang header");

  if (!/[ \t]/.test(body)) {
    return {
      operation: "console",
      profile: null,
      target: requireTarget(line, body),
      resultTarget: null,
      shorthand: true,
    };
  }

  const shorthandParts = body.trim().split(/[ \t]+/);
  if (
    shorthandParts.length === 2
    && shorthandParts[0].startsWith("host.ns.")
    && TARGET_RE.test(shorthandParts[0])
    && TARGET_RE.test(shorthandParts[1])
  ) {
    const target = requireTarget(line, shorthandParts[0]);
    const resultTarget = requireTarget(line, shorthandParts[1]);
    if (target === resultTarget) invalid(line, "console result target must differ from the console target");
    return { operation: "console", profile: null, target, resultTarget, shorthand: true };
  }

  const firstSeparator = body.search(/[ \t]/);
  const profile = body.slice(0, firstSeparator);
  if (!PROFILE_RE.test(profile)) {
    const hint = profile.startsWith("host.ns.")
      ? "; to reuse a console write ! <console-target> [result-target] where both are identifiers"
      : "";
    invalid(line, `invalid profile ${JSON.stringify(profile)}; expected a lowercase profile name${hint}`);
  }

  const afterProfile = body.slice(firstSeparator).replace(/^[ \t]+/, "");
  if (!afterProfile) invalid(line, "missing operation");
  const operationEnd = afterProfile.search(/[ \t]/);
  const operation = operationEnd < 0 ? afterProfile : afterProfile.slice(0, operationEnd);
  if (!OPERATIONS.has(operation)) {
    invalid(line, `unknown operation ${JSON.stringify(operation)}; expected run, console, write, patch, readme, or host_apply`);
  }
  const rest = operationEnd < 0 ? "" : afterProfile.slice(operationEnd + 1);

  if (operation === "patch") {
    if (rest) invalid(line, "patch does not accept a path or target");
    return { operation, profile };
  }
  if (operation === "write") {
    if (!rest) invalid(line, "write requires a path");
    return { operation, profile, path: rest };
  }
  if (["run", "readme", "host_apply"].includes(operation) && !rest) {
    return { operation, profile, target: null, shorthand: false };
  }
  if (operation === "console") {
    const parts = rest.trim().split(/[ \t]+/).filter(Boolean);
    if (parts.length < 1 || parts.length > 2) {
      invalid(line, "console requires a console target and at most one result target");
    }
    const target = requireTarget(line, parts[0]);
    const resultTarget = parts[1] ? requireTarget(line, parts[1]) : null;
    if (target === resultTarget) invalid(line, "console result target must differ from the console target");
    return { operation, profile, target, resultTarget, shorthand: false };
  }
  if (!rest || /[ \t]/.test(rest)) {
    invalid(line, `${operation} requires exactly one target`);
  }
  return { operation, profile, target: requireTarget(line, rest), shorthand: false };
}

function dispatcherNameFor(source) {
  let suffix = 0;
  while (source.includes(`__hostBangDispatcher${suffix}`)) suffix += 1;
  return `__hostBangDispatcher${suffix}`;
}

function statementFor(cell, index, dispatcherName) {
  const call = `${dispatcherName}`;
  if (["run", "readme", "host_apply"].includes(cell.operation)) {
    return cell.target
      ? `{ ${cell.target} = await ${call}.${cell.operation}(${index}); }`
      : `{ await ${call}.${cell.operation}(${index}); }`;
  }
  if (cell.operation === "write") return `{ await ${call}.write(${index}); }`;
  if (cell.operation === "patch") return `{ await ${call}.patch(${index}); }`;
  const resultPrefix = cell.resultTarget ? `${cell.resultTarget} = ` : "";
  if (cell.shorthand) {
    return `{ ${resultPrefix}await ${call}.console(${index}, typeof ${cell.target} === "undefined" ? undefined : ${cell.target}); }`;
  }
  return `{ if (typeof ${cell.target} === "undefined") ${cell.target} = await ${call}.open(${index}); ${resultPrefix}await ${call}.console(${index}, ${cell.target}); }`;
}

/**
 * Parse raw bang cells before JavaScript parsing and replace them with calls to
 * a host-side dispatcher. Payloads and paths remain exclusively in `cells`.
 */
export function transformBangCells(input) {
  const source = String(input ?? "");
  const lines = sourceLines(source);
  const transformedLines = lines.map((line) => ({ ...line }));
  const dispatcherName = dispatcherNameFor(source);
  const cells = [];
  const apis = new Set();
  let bangIndex = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const headerLine = lines[index];
    const marker = /^(!+) /.exec(headerLine.text)?.[1];
    if (!marker) continue;
    const currentBangIndex = ++bangIndex;
    let header;
    try {
      header = parseHeader(headerLine, marker);
    } catch (error) {
      if (error instanceof BangSyntaxError && error.bangIndex == null) error.setBangIndex(currentBangIndex);
      throw error;
    }
    let eofIndex = index + 1;
    const terminator = `${marker} <EOF>`;
    while (eofIndex < lines.length && lines[eofIndex].text !== terminator) eofIndex += 1;
    if (eofIndex >= lines.length) {
      throw new BangSyntaxError(
        `missing ${terminator}; if this was an intended complete long payload, retry the same full cell once before splitting it-an incomplete generation can look exactly like a missing terminator`,
        headerLine.number,
        currentBangIndex,
      );
    }

    const payloadStart = headerLine.end;
    const payloadEnd = lines[eofIndex].start;
    const cell = Object.freeze({
      ...header,
      payload: source.slice(payloadStart, payloadEnd),
      headerLine: headerLine.number,
      bangIndex: currentBangIndex,
    });
    const cellIndex = cells.push(cell) - 1;
    transformedLines[index].text = statementFor(cell, cellIndex, dispatcherName);
    for (let consumed = index + 1; consumed <= eofIndex; consumed += 1) {
      transformedLines[consumed].text = "";
    }
    apis.add(cell.operation === "console" ? "ns" : cell.operation);
    index = eofIndex;
  }

  return Object.freeze({
    source,
    transformedSource: transformedLines.map((line) => line.text + line.eol).join(""),
    cells: Object.freeze(cells),
    apis: Object.freeze([...apis]),
    dispatcherName,
  });
}

export function listBangApis(source) {
  try {
    return transformBangCells(source).apis;
  } catch {
    return [];
  }
}
