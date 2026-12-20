import { AsyncLocalStorage } from "node:async_hooks";

// The execution context follows asynchronous calls after the MCP waiter leaves.
export const applyDeadlineGate = new AsyncLocalStorage();
