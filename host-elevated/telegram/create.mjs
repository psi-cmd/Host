import { createTelegramCapability } from "./runtime.mjs";

export default async ({ secrets, cacheDir }) => createTelegramCapability({
  secrets,
  cacheDir,
  makeClient: async ({ apiId, apiHash, session }) => {
    const [{ TelegramClient }, { StringSession }] = await Promise.all([
      import("teleproto"),
      import("teleproto/sessions"),
    ]);
    return new TelegramClient(new StringSession(session), apiId, apiHash, {
      connectionRetries: 3,
    });
  },
});
