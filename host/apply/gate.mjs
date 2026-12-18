import { AsyncLocalStorage } from "node:async_hooks";

// The current apply's gate ({ flowId, applyGate, hostApi, pauseDeadline,
// resumeDeadline }), set by runtime.mjs around each apply. Kernel code reads
// it to stay inside the right flow's apply and to pause its deadline.
export const applyDeadlineGate = new AsyncLocalStorage();
