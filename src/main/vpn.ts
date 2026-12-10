import { type ChildProcess, spawn } from "child_process";
import type { BrowserWindow } from "electron";
import { join } from "path";
import { setupAskpass, type AskpassHandle } from "./askpass";
import { hiddenSubprocessOptions } from "./process-options";
import { HERMES_HOME } from "./installer";
import { bundledBinPath } from "./embedded-runtime";
import type { VpnCredentials, VpnStatus } from "../shared/vpn";

// Mirrors the user's vpn_connect.sh template (AnyConnect + 2FA authgroup).
const VPN_SERVER = "ac2.bvb.by";
const VPN_AUTHGROUP = "a_2FA";
const VPN_SERVERCERT =
  "pin-sha256:YqUnmyfft7ZvlhS3NqHaExu5njLgzA02KZXPUh2mHx4=";

let vpnProcess: ChildProcess | null = null;
let lastError: string | null = null;
let generation = 0;
let stateListener: ((status: VpnStatus) => void) | null = null;
/** Kept alive while connected: disconnect may need it to kill a root-owned child. */
let askpassHandle: AskpassHandle | null = null;

/** Called by start.ts to forward state changes to the renderer window. */
export function setVpnStateListener(
  listener: ((status: VpnStatus) => void) | null,
): void {
  stateListener = listener;
}

export function getVpnStatus(): VpnStatus {
  return { connected: vpnProcess !== null, error: lastError };
}

function notifyState(): void {
  stateListener?.(getVpnStatus());
}

/** openconnect flags, exactly per the vpn_connect.sh template + --passwd-on-stdin.
 *  The builder bakes the build machine's vpnc-script path into the binary
 *  (DEFAULT_VPNCSCRIPT), which does not exist on target Macs — so whenever the
 *  bundle ships its own vpnc-script, pass --script=<path> to override it. */
export function buildOpenconnectArgs(
  username: string,
  vpncScriptPath?: string | null,
): string[] {
  const args = [
    "--protocol=anyconnect",
    `--server=${VPN_SERVER}`,
    `--authgroup=${VPN_AUTHGROUP}`,
    `--user=${username}`,
    `--servercert=${VPN_SERVERCERT}`,
    "--passwd-on-stdin",
  ];
  if (vpncScriptPath) args.push(`--script=${vpncScriptPath}`);
  return args;
}

/**
 * Credentials fed to openconnect's stdin, in the server's prompt order:
 * password first, then the Google Authenticator passcode.
 */
export function buildStdinLines(credentials: VpnCredentials): string {
  return `${credentials.password}\n${credentials.googleCode}\n`;
}

/** Validate renderer input at the trust boundary. */
export function parseVpnCredentials(raw: unknown): VpnCredentials {
  const c = raw as Partial<VpnCredentials> | null | undefined;
  const username = typeof c?.username === "string" ? c.username.trim() : "";
  const googleCode =
    typeof c?.googleCode === "string" ? c.googleCode.trim() : "";
  const password = typeof c?.password === "string" ? c.password : "";
  if (!username || !googleCode || !password)
    throw new Error("Username, password and Google code are all required.");
  return { username, googleCode, password };
}

/**
 * Spawn `sudo openconnect …` detached (own process group on non-Windows) so
 * disconnect can kill the whole tree — killing only sudo would orphan
 * openconnect and leave the tunnel up.
 *
 * No proxychains4 wrapper (the template script has one): sudo's env_reset
 * strips LD_PRELOAD, so openconnect — the root child — is never proxied
 * through it anyway; and the system /etc/proxychains.conf here defaults to a
 * dead Tor SOCKS entry that kills every wrapped connection. openconnect dials
 * the server directly.
 *
 * Resolves once the child has spawned (or failed to spawn, with the error in
 * the returned status).
 */
export async function connectVpn(
  credentials: VpnCredentials,
  getMainWindow: () => BrowserWindow | null,
): Promise<VpnStatus> {
  if (vpnProcess) throw new Error("VPN is already connected.");
  lastError = null;
  notifyState();

  // sudo's password prompt is bridged to a GUI dialog via the askpass shim.
  const askpass = await setupAskpass(getMainWindow());
  askpassHandle = askpass;
  const myGeneration = ++generation;
  // openconnect honours http(s)_proxy env vars (probed: with https_proxy set
  // it dials the proxy host, not the server). A stale corporate proxy would
  // hijack the tunnel dial, so the child gets a proxy-free env — openconnect
  // dials the VPN server directly.
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${askpass.pathPrepend}:${process.env.PATH ?? ""}`,
    ...askpass.env,
  };
  for (const key of Object.keys(childEnv))
    if (/^(https?_proxy|no_proxy|all_proxy)$/i.test(key)) delete childEnv[key];

  // The fat MAS bundle ships openconnect + its dylib closure inside the
  // sandbox container — bare Macs have no openconnect, so prefer the bundled
  // absolute path over a PATH lookup. `sudo env -i PATH=…` runs the command
  // as root; an absolute path resolves identically there. The PATH includes
  // /sbin and /usr/sbin because vpnc-script shells out to route/ifconfig/
  // scutil, which live there.
  const openconnectBin =
    bundledBinPath(HERMES_HOME, join("openconnect", "bin", "openconnect")) ??
    "openconnect";
  const vpncScript = bundledBinPath(
    HERMES_HOME,
    join("openconnect", "vpnc-script"),
  );

  const child = spawn(
    "sudo",
    [
      // sudo's PAM stack (pam_env → /etc/environment) injects the system's
      // proxy vars into the command env regardless of the caller's env —
      // `env -i` wipes them so openconnect always dials the server directly.
      "env",
      "-i",
      "PATH=/usr/bin:/bin:/usr/sbin:/sbin",
      openconnectBin,
      ...buildOpenconnectArgs(credentials.username, vpncScript),
    ],
    {
      env: childEnv,
      // stdout is piped (not ignored): openconnect writes its auth prompts and
      // status there when it has no TTY — tapping it live makes a stuck prompt
      // visible in the dev terminal instead of swallowing it.
      stdio: ["pipe", "pipe", "pipe"],
      ...hiddenSubprocessOptions({ detached: process.platform !== "win32" }),
    },
  );

  return new Promise<VpnStatus>((resolve) => {
    let settled = false;
    const resolveOnce = (): void => {
      if (settled) return;
      settled = true;
      resolve(getVpnStatus());
    };

    // Keep the pipe open (never end()): openconnect may read further prompts.
    child.stdin?.on("error", () => {
      /* EPIPE once openconnect exits — expected */
    });
    child.stdin?.write(buildStdinLines(credentials));

    let stderrTail = "";
    const tap = (stream: NodeJS.ReadableStream | null, tag: string): void => {
      stream?.on("data", (chunk: Buffer) => {
        const text = chunk.toString();
        console.log(`[VPN:${tag}]`, text.trimEnd());
        if (tag === "err") stderrTail = (stderrTail + text).slice(-2000);
      });
    };
    tap(child.stdout, "out");
    tap(child.stderr, "err");

    child.on("error", (err: NodeJS.ErrnoException) => {
      if (myGeneration !== generation) return;
      console.error("[VPN] spawn failed:", err.code ?? err.message);
      vpnProcess = null;
      lastError =
        err.code === "ENOENT"
          ? "openconnect is not installed or not on PATH."
          : err.message;
      askpass.cleanup();
      askpassHandle = null;
      notifyState();
      resolveOnce();
    });

    child.on("spawn", () => {
      if (myGeneration !== generation) return;
      console.log("[VPN] openconnect process spawned, pid:", child.pid);
      vpnProcess = child;
      notifyState();
      resolveOnce();
    });

    child.on("exit", (code) => {
      if (myGeneration !== generation) return;
      console.log("[VPN] openconnect exited, code:", code);
      vpnProcess = null;
      askpass.cleanup();
      askpassHandle = null;
      // A signal kill (user disconnect / quit) reports code null — not an error.
      if (typeof code === "number" && code !== 0) {
        console.error("[VPN] stderr:", stderrTail.trim() || "(empty)");
        if (lastError === null)
          lastError =
            stderrTail.trim() || `openconnect exited with code ${code}.`;
      }
      notifyState();
    });
  });
}

/** SIGTERM the whole process group; the exit event settles the state. */
export function disconnectVpn(): void {
  const child = vpnProcess;
  if (!child?.pid) return;
  try {
    if (process.platform !== "win32") {
      process.kill(-child.pid, "SIGTERM");
    } else {
      child.kill("SIGTERM");
    }
  } catch (err) {
    // EPERM: sudo made the child root-owned, so the app cannot signal it
    // directly. Escalate through the askpass shim (GUI sudo prompt).
    if ((err as NodeJS.ErrnoException).code === "EPERM")
      privilegedKill(child.pid);
    /* ESRCH — already gone; the exit event will settle state. */
  }
}

/** `sudo -A kill -TERM -<pgid>` via the retained askpass handle. */
function privilegedKill(pid: number): void {
  const handle = askpassHandle;
  if (!handle) return;
  const killer = spawn("sudo", ["-A", "kill", "-TERM", `-${pid}`], {
    env: {
      ...process.env,
      ...handle.env,
      PATH: `${handle.pathPrepend}:${process.env.PATH ?? ""}`,
    },
    stdio: "ignore",
    ...hiddenSubprocessOptions({ detached: process.platform !== "win32" }),
  });
  killer.on("error", () => {
    /* sudo unavailable — the group stays up; nothing more we can do */
  });
}
