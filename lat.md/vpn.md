# VPN connection button

The tab strip's right corner carries a VPN status button: grey shield = disconnected, green = connected. Disconnected clicks open a credentials popup (cached username, Google code, password); connected clicks disconnect.

## Connection lifecycle

[[src/main/vpn.ts#connectVpn]] spawns `sudo openconnect` **detached**, leading its own process group, so disconnect can kill the whole tree — killing only sudo would orphan openconnect and keep the tunnel up.

The spawned command mirrors the user's `vpn_connect.sh` template: `--protocol=anyconnect --server=ac2.bvb.by --authgroup=a_2FA --user=… --servercert=pin-sha256:… --passwd-on-stdin`, wrapped as `sudo env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin openconnect …`: sudo's PAM stack (`pam_env` → `/etc/environment`) injects the system's proxy vars into the command env on every invocation, regardless of the caller's env — `env -i` wipes them so openconnect always dials the server directly. The PATH includes `/sbin` and `/usr/sbin` because the bundled vpnc-script shells out to `route`/`ifconfig`/`scutil`, which live there. The child env also strips `http(s)_proxy`, `no_proxy` and `all_proxy` as belt-and-braces. The same orphan-prevention runs on app quit: start.ts's managed-quit callback calls `disconnectVpn`, next to `stopSshTunnel`.

The fat MAS bundle ships `openconnect` (built from the pinned upstream source by scripts/build-embedded-runtime.sh) plus its dylib closure and a sha256-pinned `vpnc-script`; connectVpn prefers the bundled binary by absolute path and passes `--script=<HERMES_HOME>/openconnect/vpnc-script` when the script is present, because the path configure baked into the binary (`DEFAULT_VPNCSCRIPT`) points at the build machine and does not exist on target Macs. Thin/system setups fall back to a PATH lookup with no `--script` override.

`sudo`'s password prompt is bridged to a GUI dialog by reusing the installer's askpass shim (`setupAskpass`: `SUDO_ASKPASS` env + a PATH shim that forces `sudo -A`); the askpass handle is cleaned up when the child exits or fails to spawn. A module-level generation counter guards every child event handler so stale callbacks from a previous connection can never mutate current state.

## Credentials and stdin order

Vanilla openconnect has no `--password`/`--passcode` flags, so credentials ride stdin via `--passwd-on-stdin`: [[src/main/vpn.ts#buildStdinLines]] writes **password first, then the Google code** — the standard AnyConnect prompt order.

The stdin pipe is deliberately left open (never `end()`) so openconnect can read later prompts; `EPIPE` on it after exit is expected and swallowed. Renderer input is validated at the trust boundary by [[src/main/vpn.ts#parseVpnCredentials]] (username/Google code trimmed, password kept verbatim, all three required). The username is cached in renderer localStorage under `hermes:vpn-username` and prefilled on the next popup open — passwords and codes are never persisted.

## State propagation

Connection state *is* the openconnect child process: module state in [[src/main/vpn.ts]] flips on spawn/error/exit and pushes to the renderer through `setVpnStateListener`, wired in start.ts to `webContents.send("vpn-state-changed", status)`.

[[src/renderer/src/screens/Layout/VpnControl.tsx]] mirrors that state into the button colour and fetches the initial state via `vpnStatus` on mount; all `window.hermesAPI` access is optional-chained because Layout tests render with partial mocks. A non-zero exit surfaces its stderr tail as the error string shown in the popup; a signal kill (user disconnect/quit) reports `code null` and is not treated as an error. Missing binaries degrade gracefully: `ENOENT` from spawn (openconnect is not installed on every machine) becomes a human-readable status error rather than an unhandled rejection.

## Caveats

Two limits worth stating plainly: the user's template wraps the command in `proxychains4` (deliberately dropped here), and translations cover only two locales.

- The `proxychains4` wrapper from `vpn_connect.sh` is **not** used: sudo's `env_reset` strips `LD_PRELOAD` (proxychains' injection vector), so openconnect — the root child — is never proxied through it anyway; and on machines where `/etc/proxychains.conf` defaults to the package's Tor SOCKS entry (proxychains-ng ships `socks4 127.0.0.1 9050` under "defaults set to tor"), wrapping kills every connection when Tor is not running. openconnect dials the server directly. If proxying the tunnel is ever required, run openconnect without sudo (or configure a reachable proxy in proxychains).
- i18n keys exist for `en` and `ru` only; the other twelve locales fall back to English via `FALLBACK_LOCALE`.