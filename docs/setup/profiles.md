# Execution profiles

Install only the execution targets you need. Check the resulting names with `host.profiles.list()`. Use the exact `on` value shown there.

## Windows and WSL

| Profile | Install or configure | Verify in the Host account's terminal |
| --- | --- | --- |
| `windows-bash` | Install Git for Windows with `winget install Git.Git`. For a custom location, set `HOST_GIT_BASH_EXE` to Git's Bash executable. | Run Git Bash and check `bash --version` there. |
| `windows-pwsh`, `windows-pwsh-admin` | Install PowerShell 7 with `winget install Microsoft.PowerShell` or set `HOST_PWSH_EXE` to the executable. The admin console needs interactive UAC approval. | `pwsh.exe -Version` |
| `wsl-<distro>` | Install WSL and a distribution, for example `wsl --install -d Ubuntu`. Complete the distribution's first launch and user setup. | `wsl.exe -l -q`, then `wsl.exe -d Ubuntu -- bash --version` for Ubuntu |

Restart Host after adding a WSL distribution so it discovers the new profile. See the [profile manual](../../skills/host/profiles.md) for console and file restrictions.

## Native Linux and macOS

Run Node.js 22+ and install dependencies on the target system. In WSL, use Linux Node and a separate Linux checkout. Run `npm ci` and `node --run start` there. Verify `/bin/bash --version` or set `HOST_BASH_EXE` to an absolute executable path in the service environment. Restart after changing the setting.

Use the `on` returned by `host.profiles.list()` and check `pwd` with that profile. The native Bash row includes `platform` and `arch`, plus the operating system `version` when available. These shells inherit the service environment and skip login files. They support commands, persistent consoles and local files. Windows desktop automation is platform-specific.

Linux names the profile after the distribution, for example `ubuntu-bash` or `debian-bash`. Host reads `ID` and `VERSION_ID` from `/etc/os-release`, falling back to `/usr/lib/os-release`. The `distro` field preserves the distribution ID. If no usable ID is available, the name is `linux-bash`. Existing calls using `linux-bash` still work. A Windows Host accessing Ubuntu through WSL uses `wsl-ubuntu`. A Host running inside Ubuntu uses `ubuntu-bash`.

On macOS, the system Bash 3.2 works for `macos-bash`. Run `node -v` and `npm -v` from the shell that starts Host. If you start it through HostLink, that shell may have a different `PATH` from your interactive terminal. Include the Node installation's `bin` directory before running setup or starting the gateway.

## Remote execution

- **SSH adapters** need a working SSH client and an accessible server. Install OpenSSH Client for the default `ssh` and `scp` commands or supply `sshExe` and `scpExe`. Check `Get-Command ssh, scp` in PowerShell and confirm authentication and the remote shell work under the Host account. File transfers use SCP.
- **Remote Host profiles** use a reachable Host MCP endpoint. Run `node --run host:remote -- add host-example --url "https://remote.example/mcp?scope=host"` and complete the OAuth prompt. For unattended use, [issue a client token on the remote gateway](../operations.md#client-tokens), then provide it locally in `HOST_REMOTE_TOKEN` or pipe the secret into the same command with `--token -` appended. The CLI verifies the remote Host before saving the credential to `.cache/host-remote/hosts.json` (override with `HOST_REMOTE_FILE`). Protect this file. Check `node --run host:remote -- list`. Removing a profile deletes its local credential. Revoke the token separately on the issuing gateway.
- **HostLink** targets connect back to Host. Follow the [HostLink guide](../hostlink.md) for the shell or execution bootstrap. Install the target runtime on the connecting machine. Verify the connected profile in `host.profiles.list()`.
- **Nested MCP servers** need the executable and arguments or HTTP endpoint configured for that server. Start with [host_mcp.example.json](../../host_mcp.example.json) and the [MCP manual](../../skills/host/mcp.md).
