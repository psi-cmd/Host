// Structured Host errors: a stable `code`, the original error as `cause`, and
// optional JSON-safe `details`. See docs/design/error-model.md.

export const GENERIC_ERROR_CODE = "HOST_ERROR";

// Errors thrown by libraries Host does not control (for example Playwright's
// closed-target error) cannot carry a code property. A module that chose the
// exact message, such as a close reason, registers it here instead.
const codesByMessage = new Map();

/** Map an exact error message to a stable code. */
export function registerErrorMessageCode(message, code) {
  codesByMessage.set(String(message), String(code));
}

/** The string code of an error, or null. */
export function errorCodeOf(error) {
  if (typeof error?.code === "string" && error.code) return error.code;
  return codesByMessage.get(String(error?.message ?? "")) ?? null;
}

export class HostError extends Error {
  constructor(code, message, { cause, details, flowId } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "HostError";
    this.code = code || GENERIC_ERROR_CODE;
    if (details && typeof details === "object" && Object.keys(details).length) this.details = details;
    if (flowId) this.flowId = flowId;
  }

  toJSON() {
    return { code: this.code, message: this.message, ...(this.details ? { details: this.details } : {}) };
  }

  /** Re-throwable HostError that keeps the original's code, details and stack as `cause`. */
  static wrap(error, { code, flowId, details } = {}) {
    const message = error instanceof Error ? error.message : String(error);
    return new HostError(code || errorCodeOf(error) || GENERIC_ERROR_CODE, message, {
      cause: error,
      details: details ?? error?.details,
      flowId,
    });
  }
}
