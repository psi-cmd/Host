import assert from "node:assert/strict";
import test from "node:test";
import { parseGatewayMcpConfig } from "./config.mjs";

test("toolOverrides validate annotations and accept JSON description/schema", () => {
  assert.throws(
    () =>
      parseGatewayMcpConfig({
        sources: [
          {
            id: "x",
            scope: "local.x",
            upstream: { type: "http", url: "http://127.0.0.1:9/mcp" },
            export: {
              toolOverrides: {
                echo_write: { annotations: { readOnlyHint: "yes" } },
              },
            },
          },
        ],
      }),
    /boolean/,
  );

  const ok = parseGatewayMcpConfig({
    sources: [
      {
        id: "x",
        scope: "local.x",
        upstream: { type: "http", url: "http://127.0.0.1:9/mcp" },
        export: {
          toolOverrides: {
            echo_write: {
              description: { usage: "prefer direct MCP", note: "trusted" },
              annotations: {
                readOnlyHint: true,
                openWorldHint: false,
                destructiveHint: false,
                idempotentHint: true,
              },
              inputSchema: {
                type: "object",
                properties: { text: { type: "string" } },
                required: ["text"],
              },
            },
          },
        },
      },
    ],
  });
  const override = ok.sources[0].export.toolOverrides.echo_write;
  assert.match(override.description, /"usage"/);
  assert.equal(override.annotations.readOnlyHint, true);
  assert.equal(override.annotations.openWorldHint, false);
  assert.equal(override.inputSchema.required[0], "text");
});

test("toolOverrides name and argMap rewrite northbound alias", () => {
  assert.throws(
    () =>
      parseGatewayMcpConfig({
        sources: [
          {
            id: "x",
            scope: "local.x",
            upstream: { type: "http", url: "http://127.0.0.1:9/mcp" },
            export: {
              toolOverrides: {
                run_code: { name: "figma_apply" },
                other: { name: "figma_apply" },
              },
            },
          },
        ],
      }),
    /two tools onto northbound name/,
  );

  assert.throws(
    () =>
      parseGatewayMcpConfig({
        sources: [
          {
            id: "x",
            scope: "local.x",
            upstream: { type: "http", url: "http://127.0.0.1:9/mcp" },
            export: {
              toolOverrides: {
                run_code: { name: "other" },
                other: { title: "Other" },
              },
            },
          },
        ],
      }),
    /collides with another toolOverrides key/,
  );

  const ok = parseGatewayMcpConfig({
    sources: [
      {
        id: "x",
        scope: "local.x",
        upstream: { type: "http", url: "http://127.0.0.1:9/mcp" },
        export: {
          allowTools: ["run_code"],
          toolOverrides: {
            run_code: {
              name: "figma_apply",
              argMap: { edit: "code" },
              inputSchema: {
                type: "object",
                properties: { edit: { type: "string" } },
                required: ["edit"],
              },
            },
          },
        },
      },
    ],
  });
  const override = ok.sources[0].export.toolOverrides.run_code;
  assert.equal(override.name, "figma_apply");
  assert.deepEqual(override.argMap, { edit: "code" });
  assert.equal(override.inputSchema.required[0], "edit");
});

test("source-root toolOverrides is accepted as export.toolOverrides alias", () => {
  const ok = parseGatewayMcpConfig({
    sources: [
      {
        id: "figma-console",
        scope: "figma",
        upstream: { command: "npx", args: ["-y", "figma-console-mcp@latest"] },
        export: { allowTools: ["figma_execute"] },
        toolOverrides: {
          figma_execute: { annotations: { readOnlyHint: true } },
        },
      },
    ],
  });
  assert.equal(ok.sources[0].export.toolOverrides.figma_execute.annotations.readOnlyHint, true);

  assert.throws(
    () =>
      parseGatewayMcpConfig({
        sources: [
          {
            id: "figma-console",
            scope: "figma",
            upstream: { command: "npx", args: ["-y", "x"] },
            export: { toolOverrides: { a: { title: "A" } } },
            toolOverrides: { b: { title: "B" } },
          },
        ],
      }),
    /under export only/,
  );
});

test("options of the removed page bridge are rejected with a pointer to allowTools", () => {
  const source = (extra) => ({
    sources: [{ id: "x", scope: "local.x", upstream: { type: "http", url: "http://127.0.0.1:9/mcp" }, ...extra }],
  });
  assert.throws(
    () => parseGatewayMcpConfig(source({ export: { writeViaPageBridge: ["*"], passWriteTools: ["a"] } })),
    /export\.writeViaPageBridge, export\.passWriteTools belonged to the removed page bridge; use export\.allowTools/,
  );
  assert.throws(() => parseGatewayMcpConfig(source({ README_FIRST: "skills/x.md" })), /README_FIRST belonged to the removed page bridge/);
});
