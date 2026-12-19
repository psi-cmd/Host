# Security

Host runs code. Anyone who can call the `host` mount, or any mount that reaches it, can run commands and read or write files as the account Host runs under. Treat a Host token like a login to that account.

## What Host guards

- **No accidental exposure.** The gateway listens on `127.0.0.1` by default. It refuses to start when it could be reached from another machine without a passcode: a non-loopback `HOST`, or an `MCP_PUBLIC_ORIGIN` naming another host, needs `MCP_AUTH_PASSCODE` with authentication on.
- **Authentication once exposed.** MCP requests need an OAuth access token issued after the passcode, or a client token from `npm run host:token`. OAuth access tokens expire (one hour by default) and are renewed with refresh tokens that lapse after 30 days unused; client tokens expire unless issued with `--ttl never`, and both can be revoked. Clients on the Host machine use the local token (`data/local-token`), which only the Host account can read; no request is trusted for coming from `127.0.0.1`, because a tunnel or reverse proxy on the machine delivers internet requests from there too. The gateway opens one port. The gateway has no unauthenticated administration endpoint on its public listener; `gateway_mcp.json` changes apply when the file is saved.
- **HostLink remotes.** A remote machine that joins through the gateway must show a pairing code that you approve on the Host machine, or send `HOST_LINK_PASSWORD`. A paired remote gets a device key for its profile name only, so another connection cannot take over that name. Connections that present the local token need nothing. See Authentication in [hostlink.md](hostlink.md).

## What the deployer owns

- **Transport.** Host does not terminate TLS. Without HTTPS, anyone on the network path can read the passcode, tokens and HostLink passwords, and can replace a downloaded connect script. Put the gateway behind HTTPS (a tunnel or a reverse proxy) before exposing it; set `MCP_TRUST_PROXY` so the passcode limit sees real client addresses.
- **Who can reach the port.** Firewalls, an identity-aware proxy in front, or a private network are yours to choose. Host's own checks are the last line, not the only one.
- **The account Host runs as.** Host has that account's rights. Run it as a user without administrator rights where you can.
- **The local token file.** Whoever can read `data/local-token` has every mount. Keep the operator root inside the Host account's home (on Windows, the user profile), and do not copy the token into files other accounts can read. `npm run host:token -- local --rotate` replaces it.

## Turning checks off

`MCP_REQUIRE_AUTH=false` is accepted only on a loopback-only gateway. `HOST_LINK_PAIRING=false` without `HOST_LINK_PASSWORD` lets any remote that reaches `/host-link` register a profile and receive the commands sent to it; the Host sidecar prints a warning at startup when it runs that way.
