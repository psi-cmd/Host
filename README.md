<h1 align="center">
  <img src="docs/images/host-logo.png" alt="" height="46" align="absmiddle">
  Host
</h1>

<p align="center"><strong>A unified JavaScript execution environment for AI agents.</strong></p>
<p align="center">
  <a href="#platform-support">Platforms</a> ·
  <a href="#installation">Installation</a> ·
  <a href="#features">Features</a> ·
  <a href="#elevated-capabilities">Capabilities</a> ·
  <a href="#examples">Examples</a> ·
  <a href="#documentation">Documentation</a> ·
  <a href="LICENSE">BSD-3-Clause</a>
</p>

## Introduction

Host is a unified JavaScript execution environment for AI agents to access, compose, and extend capabilities across computers, applications, and services.

An agent writes JavaScript to operate on real computing environments, retain live objects, combine application APIs with system operations, and develop reusable capabilities. Host is shared infrastructure for agents, independent of any particular model or agent harness.

### Where Host fits

Ordinary MCP exposes tools. Code mode allows an agent to compose tools in a program. A local agent harness provides execution tools and manages the model's interaction loop. Host combines programmable access to tools and computing environments in a persistent, extensible execution service that different harnesses can share.

| | Direct MCP calls | MCP-oriented code mode | Local agent harness | Host |
| --- | --- | --- | --- | --- |
| Primary role | Tool interoperability | Programmatic tool composition | Agent execution loop | Shared execution environment |
| Programming surface | Tool schemas | Tool wrappers | Harness tools and local shell | JavaScript APIs, execution profiles and live objects |
| Cross-call state | Server-dependent | Runtime-dependent | Harness-dependent | Flow-scoped live namespace |
| Extension | MCP servers | Tools and runtime extensions | Harness-specific tools and skills | Elevated modules, profiles and MCP servers |
| Documentation | Tool descriptions and resources | Tool discovery | Harness-specific skills | Runtime-distributed manuals, API docs and skills |
| Execution target | Tool servers | Mounted tools and runtime | Usually the local machine | Local machines, remote machines and live applications |

![Where Host fits — comparison of direct MCP, code mode, local agent harnesses and Host](docs/images/host-comparison.svg)

These approaches overlap. MCP does not prohibit stateful servers; code-mode runtimes and local harnesses can also be extensible. Host's distinction is its combination of a common runtime, live flow state, heterogeneous execution targets, and centrally distributed capabilities and documentation. It does not replace the agent harness or the model's reasoning loop.

For a detailed discussion of the architectural trade-offs and design motivations, see [Why Host?](docs/advantages.md).

## Platform support

Host supports local commands, persistent consoles, file operations and authenticated connections to other Hosts on all three platforms.

| Where Host runs | Built-in shells | Tested environments |
| --- | --- | --- |
| Windows | Git Bash, PowerShell 7, elevated PowerShell consoles and optional WSL distributions | Windows 10 and 11 (primary development platform) |
| Linux | Native Bash, named for the distribution, e.g. `ubuntu-bash` or `debian-bash` | Ubuntu 26.04 and Debian 12 under WSL 2 |
| macOS | Native Bash (`macos-bash`) | macOS 15.8 on Apple silicon with system Bash 3.2 |

Windows also supports desktop automation, local OCR and UAC elevation. Browser
automation is available separately. Each [capability](#elevated-capabilities)
can have its own platform and application requirements.

An execution profile names a target. For example, a Windows Host running
commands in Ubuntu uses `wsl-ubuntu`. A Host running inside Ubuntu uses
`ubuntu-bash`. See [Profiles](#profiles) for how agents select one.

## Installation

Install Node.js 22 or later and Git on the machine that will run Host.

```bash
git clone <repository-url> Host
cd Host
npm install
```

### Shared Host service (recommended)

Run one service for your MCP clients. Agents can share installed capabilities
and connected machines while keeping their own working state in separate flows.

> **Trust model** — Host runs code with the permissions of its execution
> environments. Only connect clients you trust with those machines and
> accounts. Read [Security](docs/security.md) before granting access.

For a first run on this machine, keep the default loopback address.
From the repository root, run the following command and leave it running.

```sh
node --run start
```

### Try your first flow

1. In a second terminal in the same directory, run `node --run host:token -- local`.
   Keep the printed token private. It grants access to every mount.
2. Add a Streamable HTTP MCP server to your client at
   `http://127.0.0.1:10820/mcp?scope=host`. Supply the token as a bearer token.
   See [local client configuration](docs/operations.md#local-token) for a Codex example.
3. Send this request to your agent.

> Use Host to find out which shells are available on this machine.
> If any are missing, tell me what I'd need to install to use them.

The agent should report the shells Host detected, such as Git Bash on
Windows or Bash on Linux, and flag any unavailable profiles. You can use
Host with the shells you already have.

- **Remote clients** need a reachable HTTPS endpoint. Follow
  [remote deployment](docs/operations.md#remote-access) before publishing one.
- **Direct stdio** is available for isolated use. Configure the client to run
  `node host/mcp.mjs` from this directory. Each launch starts its own Host.
- **Optional features** can be added as needed. If a dependency is missing,
  point the agent at the [setup guides](docs/agent-setup/README.md) for that feature.

## Features

### Flow

From an agent's perspective, the Host MCP interface has just two tools:

| Tool | Purpose |
| --- | --- |
| `README_FIRST()` | Obtain a flow ID and the runtime manual, including the capability catalog. |
| `host_apply({ id, edit })` | Execute JavaScript in that flow and return results, observations, or incoming mail. |

Each apply runs fresh JavaScript in a Node-hosted evaluation context with the Host API. The flow ID identifies the persistent namespace, workspace, retained handles, and coordination context.

![Host Flow — initialization, isolated flow contexts, and shared capabilities](docs/images/host-flow.svg)

Host distributes its own operational skills: the initial manual, subsystem documentation through `host.doc(topic)`, and capability-specific documentation and optional skills through the Elevated layer. Agents discover them at runtime instead of requiring separate skill installation or synchronization for each harness.

Inside an apply, the main API surfaces are:

| API | Purpose |
| --- | --- |
| `host.ns`, `host.workspace` | Retained objects and workspace context |
| `host.profiles`, `host.run`, `host.open` | Execution environments, commands and consoles |
| `host.read`, `host.write`, `host.patch` | Text, binary and structured file operations |
| `host.elevated` | Discover, load and register domain capabilities |
| `host.observe`, `host.ocr` | Multimodal observations and local OCR |
| `host.cdp`, `host.browser`, `host.gui`, `host.desktop`, `host.frida` | Browser, desktop and native-process interfaces |
| `host.message`, `host.inbox`, `host.task` | Inter-flow communication and coordination |
| `host.ns.mcp`, `host.remote` | Other MCP servers and Host instances |

### Namespace

`host.ns` retains live objects across applies. For example, an agent can open a browser in one call and use the same browser and page in later calls.

```js
host.ns.browser = await host.browser.launch({ engine: "camoufox" });
host.ns.page = await host.ns.browser.newPage();
await host.ns.page.goto("https://example.org");
return await host.ns.page.title();
```

A later apply in the same flow:

```js
return await host.ns.page.locator("h1").innerText();
```

This is live object persistence, not JSON serialization. Retain the root browser handle; live sessions do not generally survive a Host process restart.

### Profiles

Profiles identify execution targets through the `on` argument, independently of the source language used to orchestrate them.

| Profile type | Examples |
| --- | --- |
| Local shells | Native Bash, Git Bash, PowerShell, admin PowerShell consoles |
| WSL | Bash in a selected distribution |
| SSH | Remote Bash or PowerShell through adapters |
| Host Link | Remote shells and connected JavaScript, Python or Wolfram runtimes |
| Remote Host | An authenticated Host instance accepting its own applies |

`host.profiles.list()` discovers available profiles and their supported operations. Developers can add adapters for new execution environments.

### Execution & Files

`host.run()` executes a one-shot command or evaluates code in a connected runtime. `host.open()` creates a persistent console where supported. `host.read()` and `host.write()` access files, byte APIs handle binary data, and `host.patch()` applies V4A patches with all-hunk preflight. The flow workspace supplies a default location for compatible profiles.

### Text Projection with `seek()`

An agent often needs a small, relevant portion of a large command output, file, document or analysis result. Host adds `String.prototype.seek(patterns, { maxChars? })` to the JavaScript evaluation context, allowing the agent to select bounded matching context before returning a result to the model.

```js
const { text } = await host.read("README.md");
return text.seek(["Installation", /profile/i], { maxChars: 2000 });
```

The result retains source offsets, line numbers and surrounding context where projection is needed, with explicit markers for omitted content or unmatched queries. It is a deterministic, budgeted text projection rather than a semantic search engine or an exhaustive match list.

The method is installed on the evaluation context's String prototype, not the Host process's global String prototype. See [Runtime reference](skills/host/runtime.md#seek-options).

### Bang Cell

Bang Cells allow literal source to be embedded alongside JavaScript without string escaping or interpolation. Their headers select an execution profile, operation and optional result binding.

```text
! windows-pwsh run r
$path = 'C:\Program Files'
Get-ChildItem -LiteralPath $path | Select-Object -First 3
! <EOF>
return r.stdout;
```

They also support persistent consoles, literal file writes, patches, and forwarding source to remote Hosts. Delimiter depth permits nested remote applies when needed.

See [Bang Cells](skills/host/bang.md).

### Elevated

Elevated capabilities are reusable JavaScript modules containing domain APIs, discovery metadata, documentation and optional workflow skills. Agents can load them into an apply, retain their objects, or register new capabilities at runtime when requested.

```js
const video = await host.elevated.load("youtube-observer");
return await video.transcript(url);
```

New capabilities become discoverable to other agents without registering additional MCP tools or distributing separate skill bundles. Elevated refers to a capability layer, not administrator privileges.

See [Elevated capabilities](#elevated-capabilities).

### Image & Audio Observation

Host separates media from textual program results, allowing agents to receive images and audio directly through clients that support the corresponding modalities. Images can be cropped without reducing pixel density.

For example, retrieve three video frames and observe them in the same apply:

```js
const video = await host.elevated.load("youtube-observer");
const { frames } = await video.frames(url, [10, 30, 60]);
for (const frame of frames) {
  await host.observe.image(frame.jpeg);
}
```

With the audio-analysis capability and an audio-capable model/client, an agent can listen to filtered variants of an audio excerpt instead of relying exclusively on numerical analysis:

```js
const { audio, wav } = await host.elevated.load("audio-analysis");
const clip = (await audio(await host.readBytes(inputPath)))
  .crop({ at: 10, duration: 5 }).remix(1);
await host.observe.audio(await wav([
  clip,
  clip.clone().lowpass(250),
  clip.clone().highpass(250).lowpass(2000),
  clip.clone().highpass(2000)
]));
```

Modality availability depends on the client and model.

### CDP, Browser & Computer Use

Host exposes Chromium CDP sessions and Playwright browser objects (Chrome or Camoufox). Agents can use native browser APIs, inspect and modify pages, capture images and retain browser sessions.

For Windows desktop applications, `host.gui` provides explicit UI Automation, posted messages, physical input and capture mechanisms; `host.desktop` provides higher-level actions with fallbacks. Windows-native OCR returns text and word bounding boxes, including for agents without image input support.

These are independent programmable interfaces rather than a separate agentic interaction loop. Prefer native application APIs for data and model operations when available.

### Native Instrumentation

The Frida interface supports process discovery, attachment, instrumentation code execution and runtime observations. It also supports explicit control endpoints for existing instrumentation owners.

See [Frida](skills/host/frida.md).

### Host Link

Host Link makes an existing execution environment accessible to Host over an outbound connection. The connected environment advertises a named profile. For interactive profiles, code runs inside the actual application session, not a newly spawned interpreter on the Host machine.

![Host Link — connecting system shells, live applications and language runtimes](docs/images/host-link.svg)

Potential uses include browser JavaScript, scientific application sessions such as PyMOL, Blender and Houdini, remote system recovery under complex network conditions, embedded Linux, and Android Termux. Some targets require application-specific dispatchers or platform adapters.

Mathematica is one working example. The [Wolfram Language connector](docs/host-link.md#wolfram-language) uses HTTPS long polling to receive code and return results from a running kernel. For other languages with networking libraries, ask an agent to explore how to adapt this approach to your runtime.

To connect a machine back to this service, follow [Pair a HostLink target](docs/operations.md#pair-a-hostlink-target).
If the other machine already runs Host, you can instead [connect to a remote Host](docs/operations.md#connect-to-a-remote-host)
and run complete applies in its own flows.

### Mail & Tasks

When an agent's actions pass through a shared execution service, its tool responses can also carry messages from other agents. Host Mail uses this property to provide inter-flow communication without requiring a separate polling tool call for every message.

```js
await host.message("target-flow-id", "The analysis is ready.");
```

Incoming mail can accompany subsequent apply results. Compatible provider adapters can also wake a subscribed receiving agent. Host Tasks provides persistent task records, atomic claims, reports and discussion threads.

Host Mail is distinct from the email-account capability named `mail`.

### MCP Registration

To expose other MCP servers directly to clients, use the [MCP Gateway](docs/gateway.md).
Clients can select one mount or combine several at the same endpoint, for example
`/mcp?scope=host,notes` after adding a notes server. The gateway can also run without Host.

Existing MCP servers can be configured in `host_mcp.json` and accessed as JavaScript clients:

```js
const server = host.ns.mcp["server-name"];
return await server.list();
```

Agents can invoke multiple tools in one apply, compose their results and reduce intermediate context traffic. In this mode Host resembles MCP-oriented code mode, but the same program can also use profiles, retained objects and Elevated APIs.

### Apply History

A shared Host centrally records agent execution history across clients and flows. The append-only JSONL log contains flow IDs, JavaScript source, timestamps, elapsed time, success or failure, bounded result and log previews, and observation metadata. README receipts and manual hashes help relate behavior to the instructions available at the time.

This makes agent operation amenable to empirical review: reconstruct execution sequences, identify redundant calls, repeated failures or excessive shell scripting, assess whether capabilities are being used effectively, and improve runtime APIs and agent-facing documentation based on observed behavior.

The default history path is `.cache/host-apply/history.jsonl` under the operator root, with automatic rotation. History captures Host-mediated execution rather than the model's private reasoning or actions outside Host. Recorded result previews are bounded; API mentions are a static source index, not proof of runtime execution. Logs can contain sensitive source and output.

## Elevated Capabilities

Reference integrations demonstrate the same runtime across different domains.

| Included in the current repository | Description |
| --- | --- |
| [YouTube](host-elevated/youtube-observer/) | Captions, video frames and short audio clips. |
| [Bilibili](host-elevated/bilibili-observer/) | Video search, subtitles, frames and audio; speech-to-text fallback. |
| [GitNexus](host-elevated/gitnexus/) | Structural repository queries, context, impact and traces. |
| [Mail](host-elevated/mail/) | Email search, organization, rules and composition. Provider-specific OAuth/app setup may require manual configuration. |
| [Telegram](host-elevated/telegram/) | Message history, search and chat interaction. |
| [DOI Article](host-elevated/doi-article/) | Retrieve and normalize scholarly articles. |
| [Scholar Lab](host-elevated/scholar-lab/) | Research through Google Scholar Labs. |
| [Claude](host-elevated/claude/) | Pair Claude Code with Host flows and enable mail wakeups. |
| [Blender](host-elevated/blender/) | Live Python execution, scene inspection, modeling and rendering. |
| [Houdini](host-elevated/houdini/) | Live Python in a running Houdini session, viewport capture and native images from viewers, COPs and Karma. |
| [SolidWorks](host-elevated/solidworks/) | Programmatic CAD modeling and inspection through a connected Python environment. |
| [Audio Analysis](host-elevated/audio-analysis/) | Audio editing and analysis, auditioning WAV variants and MIDI editing. |
| [Figma](host-elevated/figma/) | Inspect and edit design documents in the local Figma application. |

| Additional integrations planned for public release | Description |
| --- | --- |
| StrataRE | Details to come. |

The catalog is not fixed. An agent can add a capability when a user needs one, as described below, so an installation may hold more than this list; `host.elevated.list()` shows what it actually has.

### Build your own capability

Typically an agent reads `host.doc("elevated")` and authors a capability according to its contract. A capability consists of:

```text
host-elevated/my-tool/
  meta.json    # discovery metadata
  create.mjs   # asynchronous JavaScript factory
  doc.md       # API contract for agents
```

It may also expose workflow skills and reusable routines. Load it with `host.elevated.load("my-tool")`. Additional capability directories can be configured through `HOST_ELEVATED_PATH`.

See [Elevated authoring](skills/host/elevated.md).

## Examples

Selected real workflows from Host's execution history. Each case study includes an abridged sequence of applies, concrete results, and the limitations of the available evidence.

| Example | Highlights |
| --- | --- |
| [Designing Host's own logo with Blender](docs/examples/blender-logo.md) | Parametric geometry, agent-authored human controls, recovery and asset export |
| [Investigating and extending the SolidWorks API](docs/examples/solidworks-api-investigation.md) | Live COM probes, geometry validation, wrapper development and deployed regression tests |
| [Listening, analyzing and refining a MIDI arrangement](docs/examples/audio-midi-refinement.md) | Audio observations, source acquisition, perceptual feedback and MIDI object edits |
| [Coordinating agents through Host Mail](docs/examples/multi-agent-mail.md) | Cross-client flow identities, subscriptions and bidirectional messaging |
| [Repairing a remote Host Link connection](docs/examples/host-link-remote-recovery.md) | Remote execution, cross-platform diagnosis, connector replacement and regression tests |
| [Recovering an unbootable Windows workstation](docs/examples/windows-boot-recovery.md) | Rescue and recovery environments as profiles, snapshot rollback with a dry run, offline registry edits and crash-dump analysis |
| [Improving Host's GUI capability from execution history](docs/examples/capability-evolution-gui.md) | Historical usage analysis, defect reproduction, API and documentation improvements |

Coming soon: a case study with StrataRE.

[Browse all examples →](docs/examples/README.md)

## Documentation

| Reader | Start here |
| --- | --- |
| Exploring Host | [Why Host?](docs/advantages.md) explains the trade-offs. [Examples](docs/examples/README.md) follow real agent workflows. |
| Running a service | [Operations](docs/operations.md) covers access, connections and logs. [Security](docs/security.md) describes the trust boundary. |
| Connecting MCP servers | [Gateway](docs/gateway.md) explains mounts, scopes and forwarding. |
| Understanding a session | [Host console](docs/host-console.md) explains flow state, restarts and execution history. |
| An agent using Host | `README_FIRST()` supplies the [runtime manual](skills/host/README.md). Use `host.doc(topic)` or `host.elevated.doc(name)` for API details. |
| An agent fixing a missing dependency | [Setup](docs/agent-setup/README.md) maps the error or missing feature to the relevant repair steps. |
| Contributing code | [Architecture](docs/architecture.md) maps the layers and links to implementation and protocol references. |

## Development

```bash
npm install
npm test
```

Host is under active development. Contributions to the runtime, profiles, capability ecosystem and documentation are welcome.

## License

Host is licensed under the [BSD 3-Clause License](LICENSE).

Copyright © 2026 Longbang Liu (psi-cmd). Third-party dependencies and integrations retain their respective licenses.
