import { selectConnection } from "./accounts.mjs";
import { createGraphMailCapability } from "./graph.mjs";
import { withRules } from "./rules.mjs";
import { createMailCapability } from "./runtime.mjs";

// host.elevated.load("mail", { account }) binds one instance to one account.
// Outlook accounts use Microsoft Graph; Gmail and password accounts use IMAP.
// Both get the saved sorting rules (rules.mjs) on top.
export default async ({ secrets, cacheDir, background }, opts = {}) => {
  const selected = selectConnection({ account: opts?.account, secrets, cacheDir });
  const rules = (cap) => withRules(cap, { connection: selected.connection, cacheDir, background });
  if (selected.connection?.api === "graph") return rules(createGraphMailCapability({ ...selected, cacheDir, background }));
  return rules(createMailCapability({
    secrets,
    ...selected,
    cacheDir,
    background,
    makeClient: async (options) => {
      const { ImapFlow } = await import("imapflow");
      return new ImapFlow({ ...options, logger: false });
    },
    parse: async (source) => {
      const { simpleParser } = await import("mailparser");
      return simpleParser(source);
    },
    compose: async (options, { keepBcc }) => {
      const { default: MailComposer } = await import("nodemailer/lib/mail-composer");
      const node = new MailComposer(options).compile();
      node.keepBcc = keepBcc;
      return { raw: await node.build(), messageId: node.messageId(), envelope: node.getEnvelope() };
    },
    makeTransport: async (options) => {
      const { default: nodemailer } = await import("nodemailer");
      return nodemailer.createTransport(options);
    },
  }));
};
