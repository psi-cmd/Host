import { selectConnection } from "./accounts.mjs";
import { createMailCapability } from "./runtime.mjs";

// host.elevated.load("mail", { account }) binds one instance to one account.
export default async ({ secrets, cacheDir }, opts = {}) => createMailCapability({
  secrets,
  ...selectConnection({ account: opts?.account, secrets, cacheDir }),
  makeClient: async (options) => {
    const { ImapFlow } = await import("imapflow");
    return new ImapFlow({ ...options, logger: false });
  },
  parse: async (source) => {
    const { simpleParser } = await import("mailparser");
    return simpleParser(source);
  },
});
