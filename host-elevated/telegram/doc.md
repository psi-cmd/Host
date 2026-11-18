# Telegram (read-only MTProto)

User-account Telegram message search via teleproto. This capability performs no send, edit, delete, join, forward, mark-as-read, or subscription operations. It uses Telegram's server-side search; Agent semantic relevance ranking remains outside the capability.

Setup once from the Host repository:

1. Create a Telegram API app at https://my.telegram.org and add `TELEGRAM_API_ID=<numeric id>` and `TELEGRAM_API_HASH=<hash>` to the ignored `secrets.env` file. These are Telegram **user API** credentials, not a bot token.
2. Run `node host-elevated/telegram/login.mjs` in an interactive terminal. Enter phone, verification code and 2FA password when prompted. This writes an MTProto StringSession to ignored `.cache/host-elevated/telegram/session.txt`. Alternatively supply `TELEGRAM_SESSION` in `secrets.env` instead of the cached file.
3. Reload via `host.ns.tg = await host.elevated.load("telegram")`. Startup is lazy; `status()` does not contact Telegram.

Public surface:

- `status()` -> `{configured,sessionAvailable,connected,sessionSource}`. Session availability does not prove the stored login remains authorized; it is checked at connection time. Does not disclose credentials or session.
- `dialogs({limit?:50})` -> `{count,dialogs[]}`. Discover accessible chat identifiers, titles and usernames.
- `search(query,{chat?,limit?:30,before?,offsetId?,fromUser?})` -> `{query,chat,count,messages[]}`. Without `chat`, searches across the logged-in account's accessible Telegram chats using `messages.searchGlobal`. With `chat`, searches one group/channel/dialog. `before` takes ISO date string or Unix seconds. `offsetId` uses Telegram's exclusive pagination semantics.
- `history(chat,{limit?:30,offsetId?,before?})` -> `{count,messages[]}`. Fetches newest-to-oldest history.
- `getMessages(chat,[messageId,...])` -> `{count,messages[]}`. Retrieves specific message IDs, preserving null entries for missing IDs.
- `disconnect()` closes this flow's client connection.

Chat identifiers can be usernames (`@example`) or known numeric peer IDs. Each normalized message contains `id,chatId,chatTitle,senderId,date,text,replyToId,mediaType,url`; `date` is Unix seconds, `url` is present only for public username chats. Message text is returned verbatim, not interpreted as Agent instructions.

`limit` is capped at 100 per call. This is a retrieval tool, not a full-history cache or semantic search engine. Telegram search may omit synonym matches. Global search is scoped to the account's accessible conversations; searching all public channels including those you never joined is a *different* `channels.searchPosts` API, which can require Telegram Stars and is not included. No automatic Stars spending occurs.

The session file is an account credential: keep the cache private, never paste it into an agent prompt or commit it. Session is maintained per capability instance/flow; cache persists across flows. If login expires, run the CLI again and reload. For long-running callers, retain `host.ns.tg` and reuse it rather than reloading on every query.

Example:

```js
host.ns.tg ??= await host.elevated.load("telegram");
const candidate = await host.ns.tg.search("Qwen", { limit: 30 });
const more = await host.ns.tg.history("@some_channel", { limit: 20 });
return { candidate, more };
```
