import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";

const mocks = vi.hoisted(() => {
  const spawn = vi.fn();
  const askpassCleanup = vi.fn();
  const setupAskpass = vi.fn(async () => ({
    env: { SUDO_ASKPASS: "/tmp/askpass.sh" },
    pathPrepend: "/tmp/askpass-dir",
    cleanup: askpassCleanup,
  }));
  return { spawn, setupAskpass, askpassCleanup };
});

vi.mock("child_process", () => ({
  spawn: (...args: unknown[]) => mocks.spawn(...args),
  default: { spawn: (...args: unknown[]) => mocks.spawn(...args) },
}));

vi.mock("../src/main/askpass", () => ({
  setupAskpass: (...args: unknown[]) => mocks.setupAskpass(...args),
}));

/** Controllable stand-in for the openconnect child process. */
class FakeChild extends EventEmitter {
  pid = 4242;
  stdin = { write: vi.fn(() => true), on: vi.fn() };
  stderr = new EventEmitter();
  killSpy = vi.fn(() => true);
  kill = this.killSpy;
  emitSpawn(): void {
    this.emit("spawn");
  }
  emitError(code: string): void {
    this.emit(
      "error",
      Object.assign(new Error(`spawn Error: ${code}`), { code }),
    );
  }
  emitExit(code: number | null): void {
    this.emit("exit", code);
  }
  emitStderr(text: string): void {
    this.stderr.emit("data", Buffer.from(text));
  }
}

let currentChild: FakeChild;

beforeEach(() => {
  vi.resetModules();
  mocks.spawn.mockReset();
  mocks.askpassCleanup.mockReset();
  currentChild = new FakeChild();
  mocks.spawn.mockImplementation(
    () =>
      currentChild as unknown as ReturnType<
        (typeof import("node:child_process"))["spawn"]
      >,
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Fresh module instance per test — the module keeps connect state at top level. */
async function freshVpn(): Promise<typeof import("../src/main/vpn")> {
  return import("../src/main/vpn");
}

const creds = {
  username: "user@example.com",
  googleCode: "123456",
  password: "s3cret",
};
const getMainWindow = (): null => null;

describe("buildOpenconnectArgs", () => {
  it("matches the vpn_connect.sh template flags plus --passwd-on-stdin", async () => {
    const { buildOpenconnectArgs } = await freshVpn();
    const args = buildOpenconnectArgs("rd6e@bveb.by");
    expect(args).toContain("--protocol=anyconnect");
    expect(args).toContain("--server=ac2.bvb.by");
    expect(args).toContain("--authgroup=a_2FA");
    expect(args).toContain("--user=rd6e@bveb.by");
    expect(args).toContain(
      "--servercert=pin-sha256:YqUnmyfft7ZvlhS3NqHaExu5njLgzA02KZXPUh2mHx4=",
    );
    expect(args).toContain("--passwd-on-stdin");
    expect(args.some((a) => a.startsWith("--script="))).toBe(false);
  });

  it("appends --script when the bundle ships a vpnc-script", async () => {
    const { buildOpenconnectArgs } = await freshVpn();
    const args = buildOpenconnectArgs(
      "rd6e@bveb.by",
      "/home/u/.hermes/openconnect/vpnc-script",
    );
    expect(args).toContain("--script=/home/u/.hermes/openconnect/vpnc-script");
    // The template flags are unaffected by the override.
    expect(args).toContain("--passwd-on-stdin");
  });
});

describe("buildStdinLines", () => {
  it("feeds password first, then the Google code (server prompt order)", async () => {
    const { buildStdinLines } = await freshVpn();
    expect(buildStdinLines(creds)).toBe("s3cret\n123456\n");
  });
});

describe("parseVpnCredentials", () => {
  it("trims username/code and keeps the password verbatim", async () => {
    const { parseVpnCredentials } = await freshVpn();
    expect(
      parseVpnCredentials({
        username: " u@x ",
        googleCode: " 654321 ",
        password: " p ",
      }),
    ).toEqual({ username: "u@x", googleCode: "654321", password: " p " });
  });

  it("rejects missing fields at the trust boundary", async () => {
    const { parseVpnCredentials } = await freshVpn();
    expect(() =>
      parseVpnCredentials({ username: "", googleCode: "1", password: "p" }),
    ).toThrow();
    expect(() => parseVpnCredentials(null)).toThrow();
  });
});

describe("connectVpn", () => {
  it("spawns sudo openconnect detached and writes credentials to stdin", async () => {
    const vpn = await freshVpn();
    mocks.spawn.mockImplementation(() => {
      queueMicrotask(() => currentChild.emitSpawn());
      return currentChild as unknown as ReturnType<
        (typeof import("node:child_process"))["spawn"]
      >;
    });
    const status = await vpn.connectVpn(creds, getMainWindow);
    expect(status.connected).toBe(true);
    expect(status.error).toBeNull();

    const [cmd, args, opts] = mocks.spawn.mock.calls[0] as unknown as [
      string,
      string[],
      Record<string, unknown>,
    ];
    expect(cmd).toBe("sudo");
    expect(args.slice(0, 4)).toEqual([
      "env",
      "-i",
      // vpnc-script shells out to route/ifconfig/scutil — /sbin and /usr/sbin
      // must be reachable from the root child.
      "PATH=/usr/bin:/bin:/usr/sbin:/sbin",
      "openconnect",
    ]);
    expect(opts.detached).toBe(true);
    expect(opts.stdio).toEqual(["pipe", "pipe", "pipe"]);
    const env = opts.env as Record<string, string>;
    expect(env.SUDO_ASKPASS).toBe("/tmp/askpass.sh");
    expect(env.PATH?.startsWith("/tmp/askpass-dir:")).toBe(true);
    expect(currentChild.stdin.write).toHaveBeenCalledWith("s3cret\n123456\n");
  });

  it("passes --script=<bundled vpnc-script> when the bundle ships one", async () => {
    // The builder bakes the build machine's vpnc-script path into the binary;
    // the app must override it with the bundled copy via --script=.
    vi.doMock("../src/main/embedded-runtime", () => ({
      bundledBinPath: (_home: string, rel: string) =>
        rel === "openconnect/vpnc-script"
          ? "/home/u/.hermes/openconnect/vpnc-script"
          : null,
    }));
    try {
      const vpn = await freshVpn();
      mocks.spawn.mockImplementation(() => {
        queueMicrotask(() => currentChild.emitSpawn());
        return currentChild as unknown as ReturnType<
          (typeof import("node:child_process"))["spawn"]
        >;
      });
      const status = await vpn.connectVpn(creds, getMainWindow);
      expect(status.connected).toBe(true);
      const [, args] = mocks.spawn.mock.calls[0] as unknown as [
        string,
        string[],
        Record<string, unknown>,
      ];
      expect(args).toContain(
        "--script=/home/u/.hermes/openconnect/vpnc-script",
      );
      // The openconnect binary itself still resolves via PATH (no bundled bin
      // in this mock), i.e. the spawn prefix is unchanged.
      expect(args.slice(0, 4)).toEqual([
        "env",
        "-i",
        "PATH=/usr/bin:/bin:/usr/sbin:/sbin",
        "openconnect",
      ]);
    } finally {
      vi.doUnmock("../src/main/embedded-runtime");
    }
  });

  it("strips proxy env vars from the spawned child", async () => {
    process.env.HTTPS_PROXY = "http://stale-proxy:8080";
    process.env.https_proxy = "http://stale-proxy:8080";
    try {
      const vpn = await freshVpn();
      mocks.spawn.mockImplementation(() => {
        queueMicrotask(() => currentChild.emitSpawn());
        return currentChild as unknown as ReturnType<
          (typeof import("node:child_process"))["spawn"]
        >;
      });
      await vpn.connectVpn(creds, getMainWindow);
      const [, , opts] = mocks.spawn.mock.calls[0] as unknown as [
        string,
        string[],
        Record<string, unknown>,
      ];
      const env = opts.env as Record<string, string | undefined>;
      expect(env.HTTPS_PROXY).toBeUndefined();
      expect(env.https_proxy).toBeUndefined();
    } finally {
      delete process.env.HTTPS_PROXY;
      delete process.env.https_proxy;
    }
  });

  it("surfaces ENOENT gracefully when openconnect is missing", async () => {
    const vpn = await freshVpn();
    mocks.spawn.mockImplementation(() => {
      queueMicrotask(() => currentChild.emitError("ENOENT"));
      return currentChild as unknown as ReturnType<
        (typeof import("node:child_process"))["spawn"]
      >;
    });
    const status = await vpn.connectVpn(creds, getMainWindow);
    expect(status.connected).toBe(false);
    expect(status.error).toMatch(/not installed/i);
    expect(vpn.getVpnStatus().connected).toBe(false);
  });

  it("refuses a second connect while one is running", async () => {
    const vpn = await freshVpn();
    mocks.spawn.mockImplementation(() => {
      queueMicrotask(() => currentChild.emitSpawn());
      return currentChild as unknown as ReturnType<
        (typeof import("node:child_process"))["spawn"]
      >;
    });
    await vpn.connectVpn(creds, getMainWindow);
    await expect(vpn.connectVpn(creds, getMainWindow)).rejects.toThrow(
      /already connected/i,
    );
  });

  it("notifies the state listener on spawn and on non-zero exit", async () => {
    const vpn = await freshVpn();
    const seen: Array<{ connected: boolean; error: string | null }> = [];
    vpn.setVpnStateListener((s: { connected: boolean; error: string | null }) =>
      seen.push(s),
    );
    mocks.spawn.mockImplementation(() => {
      queueMicrotask(() => currentChild.emitSpawn());
      return currentChild as unknown as ReturnType<
        (typeof import("node:child_process"))["spawn"]
      >;
    });
    await vpn.connectVpn(creds, getMainWindow);
    currentChild.emitStderr("authentication failed");
    currentChild.emitExit(1);
    expect(seen.some((s) => s.connected)).toBe(true);
    expect(vpn.getVpnStatus()).toEqual({
      connected: false,
      error: "authentication failed",
    });
  });
});

describe("disconnectVpn", () => {
  it("SIGTERMs the whole process group, then settles state on exit", async () => {
    const vpn = await freshVpn();
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    mocks.spawn.mockImplementation(() => {
      queueMicrotask(() => currentChild.emitSpawn());
      return currentChild as unknown as ReturnType<
        (typeof import("node:child_process"))["spawn"]
      >;
    });
    await vpn.connectVpn(creds, getMainWindow);
    vpn.disconnectVpn();
    expect(killSpy).toHaveBeenCalledWith(-4242, "SIGTERM");
    currentChild.emitExit(null); // signal kill → code null, not an error
    expect(vpn.getVpnStatus()).toEqual({ connected: false, error: null });
  });

  it("is a no-op when nothing is connected", async () => {
    const vpn = await freshVpn();
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    vpn.disconnectVpn();
    expect(killSpy).not.toHaveBeenCalled();
  });
});
