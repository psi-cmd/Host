import { selectConnection } from "./accounts.mjs";
import { createGraphMailCapability } from "./graph.mjs";
import { pageConnection } from "./page.mjs";
import { withRules } from "./rules.mjs";
import { createMailCapability } from "./runtime.mjs";

// host.elevated.load("mail", { account }) binds one instance to one account.
// Outlook accounts use Microsoft Graph; Gmail and password accounts use IMAP.
// load("mail", { on }) works through a signed-in Outlook web page connected as
// a JavaScript profile instead (page.mjs), with the same Graph backend.
// All get the saved sorting rules (rules.mjs) on top.
export default async ({ host, secrets, cacheDir, background }, opts = {}) => {
  if (opts?.on !== undefined) {
    if (opts.account !== undefined) throw new TypeError("Pass either account or on, not both.");
    if (typeof opts.on !== "string" || !opts.on.trim()) throw new TypeError("on must be the name of a connected JavaScript profile.");
    const { connection, fetchImpl } = await pageConnection({ host, on: opts.on.trim().toLowerCase() });
    const cap = createGraphMailCapability({ connection, accountNames: [], fetchImpl, cacheDir, background });
    return withRules(cap, { connection, cacheDir, background, fetchImpl });
  }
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
