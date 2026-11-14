# Nested MCP clients

`host.ns.mcp["server-name"].list()` shows a configured nested MCP catalog. If it exposes `README_FIRST`, call that before other tools, then use `.call(name, args)`.

`host_mcp.json` configures process-wide stdio or HTTP clients. The `host.ns.mcp` key is reserved; do not overwrite it.
