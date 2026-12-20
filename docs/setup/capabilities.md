# Elevated capability setup

For `HOST_CAPABILITY_UNAVAILABLE`, inspect `return host.elevated.doc("mail")`
with the affected name substituted. Follow the `hint` and `doc` in each required
`missing` entry. Check `optionalMissing` only for the operation that failed.
After repair, load the capability again and use the new handle. The sections
below cover application setup, credentials and checks beyond package loading.

## audio-analysis

The root install supplies AudioJS and `midi-file`. Load `audio-analysis` and decode a short recording with `await aa.audio(await host.readBytes(path))`, where `aa` is the loaded capability. For playback through Host, see [when FFmpeg is needed](native.md#audio-conversion).

## bilibili-observer

Try `metadata(video)` on a public video first. For subtitles that require login, use [Chrome cookie export](cdp.md) or set `BILIBILI_SESSDATA` in the operator's `secrets.env`, then reload the capability.

Only `from: "whisper"` on an uncached transcript needs a local speech recognition backend. Set up the backend and model, then add the ignored [local adapter](../../host-elevated/bilibili-observer/DEVELOPMENT.md#local-whisper-adapter) at the reported `adapterPath`. An absent adapter returns `whisper_adapter_missing`. Native subtitles and existing transcripts remain available.

## youtube-observer

Install the root npm dependencies, including the platform binaries for media processing. Try `transcript(videoId)` with a public captioned video. For account-gated requests, follow [YouTube login capture](cdp.md) and reload the capability. The observers can read public content without a running debug browser. Access restrictions on the video still apply.

## doi-article

Install [Camoufox](browser.md) with `npm run browser:camoufox`. Check `fetch(doi)` on an accessible article. If the publisher requires a subscription, have the operator sign in with the shared Camoufox profile and retry. A Chrome or CDP login belongs to a different profile.

## scholar-lab

Use the same [Camoufox installation](browser.md). The Google account must have access to Scholar Labs. Call `await scholar.openSignIn()` on the loaded capability for interactive sign-in and `await scholar.setHeadless(true)` after completion. Switching modes restarts the shared browser. Retry a paper search. The [manual](../../host-elevated/scholar-lab/doc.md) distinguishes missing sign-in, a blocked page and network failures.

## blender

Install Blender locally. On Windows, Host searches the Blender Foundation directory under Program Files. For other locations, set `HOST_BLENDER_EXE` in `secrets.env` to the executable, or pass `{ exe: absolutePath }` to `host.elevated.load("blender", ...)` for one load. Call `await blender.open()` and check for `host-blender-py` in `host.profiles.list()`. This can launch Blender and requires a reachable local HostLink listener. Blender's bundled Python is sufficient. The persistent add-on is optional and changes Blender's startup preferences.

## figma

Install the Figma desktop application. Host starts `%LOCALAPPDATA%/Figma/Figma.exe` by default; for another location set `HOST_FIGMA_EXE` in `secrets.env`, or pass `{ exe: absolutePath }` to `host.elevated.load("figma", ...)` for one load. A web editor in a debug browser needs no desktop application; see the [manual](../../host-elevated/figma/doc.md).

## houdini

Install Houdini locally. On Windows, Host picks the newest `Houdini <version>` folder under `Program Files/Side Effects Software`. For other locations, set `HOST_HOUDINI_EXE` in `secrets.env` to the executable, or pass `{ exe: absolutePath }` to `host.elevated.load("houdini", ...)` for one load. Call `await houdini.open()` until it returns `houdini-py`; a cold start takes several calls, as the [manual](../../host-elevated/houdini/doc.md) describes. It launches Houdini with a temporary startup script and installs nothing permanently. It requires a reachable local HostLink listener. Houdini's bundled Python is sufficient.

## solidworks

Use Windows x64 with x64 Node, SOLIDWORKS, .NET Framework 4.8 or later and a base x64 CPython 3.11–3.14 installation.

1. Obtain or build the [SwPy Host runtime](https://github.com/psi-cmd/SolidWorks-Python) as its README describes; that README, not this page, is the reference for the runtime. A release archive is built for one SOLIDWORKS version, named in the archive and its manifest. For another version, or when the releases lag behind the fork's source, build from source. Follow its registration instructions as the user running SOLIDWORKS. Use a short installation path and supply matching local SOLIDWORKS interop assemblies. See the [runtime layout and checks](../../host-elevated/solidworks/DEVELOPMENT.md).
2. Provide a `winax` package built for the running Node ABI. For example, install it in a dedicated directory with `npm install --prefix C:/sw-client winax` and set `HOST_SW_WINAX` to `C:/sw-client/node_modules/winax` in `secrets.env` or the Host process environment. The install compiles winax's native module with node-gyp, which needs Visual Studio Build Tools with the "Desktop development with C++" workload and a Python 3 for node-gyp; run it with the same Node that runs Host. Check the result with `node -e "require('C:/sw-client/node_modules/winax')"`. If the application path cannot be discovered, set `HOST_SW_EXE` to its executable.
3. Call `await sw.open()` on the loaded capability. It can start SOLIDWORKS. Check for `host-solidworks-py` in the flow. Use the returned `HOST_SW_*` diagnostic to distinguish missing registration, assembly mismatches, native package problems and Python initialization errors.

## gitnexus

Install Git, Node and the GitNexus CLI with `npm install -g gitnexus` in the environment that owns the repository. A WSL repository needs its own installation inside that distribution. Verify `git --version` and `gitnexus --version` there, then check `await gitnexus.repo(path).status()`. Loading the adapter alone does not verify the CLI or create an index. See the [GitNexus manual](../../host-elevated/gitnexus/doc.md) before indexing or installing hooks.

## claude

The receiver needs Claude Code and a local stdio channel in addition to the ordinary Host MCP connection. Configure a trusted local MCP server in Claude Code, replacing the absolute path below with your checkout path. Use the same operator root for both processes.

```json
{
  "mcpServers": {
    "host-mail-channel": {
      "command": "node",
      "args": ["C:/src/Host/host-elevated/claude/channel-server.mjs"]
    }
  }
}
```

For a Claude Code installation that supports development channels, start `claude --dangerously-load-development-channels server:host-mail-channel` after reviewing the local server. Check that the session receives a pairing event. Use its channel ID with the [receiver](../../host-elevated/claude/doc.md). Each Claude Code session launches its own channel.

## mail

Choose one connection method. See the [mail account guide](../../host-elevated/mail/doc.md#accounts) for selecting an account and recovering a login.

- **Gmail** requires a desktop OAuth client with `MAIL_GOOGLE_CLIENT_ID` and `MAIL_GOOGLE_CLIENT_SECRET` in `secrets.env`. Enable the Gmail API in the project. Configure the consent screen for the intended accounts and add test users when in testing mode. Host requests `https://mail.google.com/` for mail and `https://www.googleapis.com/auth/gmail.settings.basic` for filters, plus `openid email`. Testing grants may need frequent reauthorization.
- **Outlook.com and Microsoft 365** use `MAIL_MICROSOFT_CLIENT_ID` with a desktop redirect URI of `http://localhost`. Choose personal accounts for Outlook.com. For work or school accounts include organizational tenants and sign in as `m365`. Host requests delegated Graph permissions `Mail.ReadWrite`, `Mail.Send` and `MailboxSettings.ReadWrite`, plus `offline_access openid email`. Obtain any required administrator consent.
- Run `npm run mail:login -- <gmail|outlook|m365> <account-name> [address-hint]` for each OAuth account. The browser sign-in checks mailbox access and saves a local refresh token with the granted permissions. If sending or rule management is missing, repeat sign-in with the corresponding permission selected and reload the account.
- **Password IMAP** uses `MAIL_IMAP_HOST`, `MAIL_IMAP_USER` and `MAIL_IMAP_PASS`. Set `MAIL_IMAP_PORT` and `MAIL_IMAP_SECURE` if needed. Enable IMAP and use an app password or authorization code where required. Configure `MAIL_SMTP_HOST` for sending, with `MAIL_SMTP_PORT`, `MAIL_SMTP_SECURE` and separate `MAIL_SMTP_USER` / `MAIL_SMTP_PASS` when needed. The account name is `imap`.
- **Outlook web** can use a connected, signed-in JavaScript profile. Load with `{ on: profileName }` instead of selecting a saved account.

Verify the selected account with a read-only mailbox operation. Never commit or share the cached credentials.

## telegram

Create a user API application at [my.telegram.org](https://my.telegram.org). Set numeric `TELEGRAM_API_ID` and `TELEGRAM_API_HASH` in `secrets.env`. Run `npm run telegram:login` in an interactive terminal and complete authentication there. Use a user API application, not a bot token. Login obtains a fresh authorization and replaces the local session only after success. An existing `TELEGRAM_SESSION` overrides the saved file. Remove the override to use a new local login.

Check `status()` on the loaded capability for local session availability. Only connecting verifies authorization. Use one client per session and disconnect it before reloading. See the [Telegram manual](../../host-elevated/telegram/doc.md).
