# Design: structured Host errors

Status: proposed.

## Problem

- `HostEditError` carries only `message` and `sessionId`.
- `host/runtime.mjs` rebuilds errors from their message in 14 places
  (`new HostEditError(error instanceof Error ? error.message : String(error), flowId)`),
  dropping `code`, `cause` and the original stack.
- Stable codes exist but live in message text (`PATCH_NO_HUNK_MATCH: …`,
  `HOST_REPLACE_AMBIGUOUS_MATCH: …`) or on a few ad-hoc `error.code` values
  (`ERR_HOST_COMMAND_TIMEOUT`, `ERR_HOST_CONSOLE_CLOSED`). Tests, the MCP
  payload and the apply-history audit therefore match messages with regular
  expressions.
- Capabilities define unrelated error classes (`ChatGPTCapabilityError`,
  `HostGuiTargetError`, `PatchApplyError`, `PluginAdapterError`).

## Design

1. `host/errors.mjs` defines

   ```js
   class HostError extends Error {
     constructor(code, message, { cause, details, flowId } = {})
     // code: stable UPPER_SNAKE identifier; details: small JSON-safe object
     toJSON() // { code, message, details }
     static wrap(error, { code, flowId, details }) // keeps cause and error.code
   }
   ```

   `HostEditError` stays as the flow-bound subclass so existing `instanceof`
   checks keep working.
2. Every rewrap becomes `HostError.wrap(error, { flowId })`: the original is
   kept as `cause`, and its `code` is kept unless the caller supplies a more
   specific one. Errors with no code get `HOST_ERROR`.
3. `PatchParseError`, `PatchApplyError`, `HostGuiTargetError` and the
   capability error classes extend `HostError` and set their codes on the
   property instead of (only) in the message.
4. The MCP result for a failed apply adds `code` (and `details` when present)
   beside the existing `error` string and `traceback`.
5. The apply history records `errorCode`, so audits group failures by code
   instead of by message pattern.

## Compatibility

- Existing codes keep their spelling; agents and the manual already use them.
  New codes use `<AREA>_<CONDITION>` (for example `PROFILE_NOT_CONNECTED`).
- During the transition the `error` string keeps its `CODE: ` prefix, so
  current tests and audits continue to work; it can be dropped once they
  read `code`.

## Rollout

1. Add `host/errors.mjs` with unit tests; make `HostEditError` a subclass.
2. Replace the 14 lossy rewraps (the structure ratchet drops to 0 for
   `lossy-error-rewrap`).
3. Move patch/replace/run codes onto the `code` property.
4. Add `code`/`details` to the MCP payload and `errorCode` to the apply history.
5. Migrate capability error classes one capability at a time.

## Open questions

- Should the `CODE: ` message prefix be removed after step 4, or kept for
  human readability in chat transcripts?
- Should the `ERR_` prefix of `ERR_HOST_COMMAND_TIMEOUT` and
  `ERR_HOST_CONSOLE_CLOSED` be normalized to the `<AREA>_<CONDITION>` style,
  accepting a one-time manual change?
