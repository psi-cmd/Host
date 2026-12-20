# Structured Host errors

Use a stable code to identify the failure and a message to explain it.
Consumers can group failures by code even when the message contains a path,
a profile name or a translated explanation.

## Creating and wrapping errors

[HostError](../../host/errors.mjs) accepts a code, a message and an optional
object with `cause`, `details` and `flowId`. Use an area and a condition for
new codes, such as `HOST_COMMAND_TIMEOUT` or `PROFILE_CAPABILITY_MISSING`.
Keep existing codes stable, including `PATCH_*` and `HOST_REPLACE_*`.

Use `HostError.wrap(error, { flowId })` when adding context to a failure.
It retains the original error as `cause` and carries forward its details.
The caller can supply a more specific code or replacement details.
Without an explicit code, Host looks for a nonempty string on `error.code`,
then an exact message registered with `registerErrorMessageCode`, then
falls back to `HOST_ERROR`. Reserve message registration for external
libraries where Host controls the exact message but cannot set a code.

[HostEditError](../../host/runtime.mjs) binds a failure to an edit.
Its wrapper takes the session ID as the second argument and preserves
the original cause, code and details.

## What crosses the process boundary

- `HostError.toJSON()` returns `code`, `message` and optional `details`.
  Keep details small and JSON-safe. The cause stays available locally.
- The [MCP handler](../../host/mcp.mjs) returns a failed apply with
  `isError: true`. The JSON text includes the flow ID, the message in
  `error`, and the code in `code`. It can also include safe details,
  a traceback, a hint or mail. Only rejection or failure of the current
  edit sets this flag. See the [response contract](host-apply-response.md).
- The [apply log](../../host/apply/log.mjs) records `errorCode` for failures
  and `null` for successes.
