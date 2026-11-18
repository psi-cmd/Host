import { createMailCapability } from "./runtime.mjs";

export default async ({ secrets, cacheDir }) => createMailCapability({
  secrets,
  cacheDir,
  makeClient: async (options) => {
    const { ImapFlow } = await import("imapflow");
    return new ImapFlow({ ...options, logger: false });
  },
  parse: async (source) => {
    const { simpleParser } = await import("mailparser");
    return simpleParser(source);
  },
});
