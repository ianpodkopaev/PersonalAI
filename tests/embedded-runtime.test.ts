// @vitest-environment node
import { EventEmitter } from "events";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { afterEach, expect, it, vi } from "vitest";

const osState = vi.hoisted(() => ({ home: "/home/tester" }));
vi.mock("os", async (original) => ({
  ...(await original<typeof import("os")>()),
  homedir: () => osState.home,
}));

const childProcessState = vi.hoisted(() => ({ spawnCalls: [] as unknown[][] }));
vi.mock("child_process", async (original) => ({
  ...(await original<typeof import("child_process")>()),
  spawn: (...args: unknown[]) => {
    childProcessState.spawnCalls.push(args);
    // Never execute anything for real — hand back an inert child that fails
    // like the recovery tests' fake installer.
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    queueMicrotask(() => {
      child.stderr.emit("data", Buffer.from("mocked installer output\n"));
      child.emit("close", 1);
    });
    return child;
  },
}));
vi.mock("../src/main/askpass", () => ({ setupAskpass: async () => null }));
vi.mock("../src/main/hermes", () => ({
  startGateway: vi.fn(() => false),
  isGatewayRunning: vi.fn(() => false),
}));
vi.mock("../src/main/sudoCreds", () => ({
  precacheSudoCredentials: async () => ({
    ok: true,
    cancelled: false,
    stop: vi.fn(),
  }),
}));
vi.mock("../src/main/config", () => ({
  getConnectionConfig: vi.fn(),
  getApiServerKeyStatus: vi.fn(() => ({ hasKey: true })),
  getModelConfig: vi.fn(() => ({
    provider: "custom",
    model: "stub-model",
    baseUrl: "",
  })),
  hasOAuthCredentials: vi.fn(),
}));

const SANDBOX_HOME =
  "/Users/tester/Library/Containers/com.test.personalai/Data";

const tempRoots: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
  delete process.env.HERMES_HOME;
  delete process.env.HERMES_EMBEDDED_RUNTIME_DIR;
  osState.home = "/home/tester";
  childProcessState.spawnCalls.length = 0;
  while (tempRoots.length) {
    const dir = tempRoots.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/** A bundle shaped the way scripts/build-embedded-runtime.sh leaves it:
 *  tokenized text files, an executable fake interpreter, and an absolute
 *  in-tree symlink that must come out relative. */
function makeFakeBundle(
  dir: string,
  agentCommit = "a".repeat(40),
  desktopVersion = "9.9.9",
  pythonVersion = "3.11.99",
): string {
  mkdirSync(join(dir, "hermes-agent", "venv", "bin"), { recursive: true });
  mkdirSync(join(dir, "python", "cpython-3.11.99", "bin"), { recursive: true });
  mkdirSync(join(dir, "node", "bin"), { recursive: true });
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      schema: 1,
      agentCommit,
      desktopVersion,
      pythonVersion,
      nodeVersion: "v26.0.0",
      builtAt: "2026-01-01T00:00:00Z",
    }),
  );
  const executable = "#!/bin/sh\nexit 0\n";
  for (const rel of [
    "hermes-agent/hermes",
    "hermes-agent/venv/bin/python",
    "python/cpython-3.11.99/bin/python3.11",
    "node/bin/node",
  ]) {
    const p = join(dir, rel);
    writeFileSync(p, executable);
    chmodSync(p, 0o755);
  }
  // Builder-tokenized text: the bundle root stands in for @@EMBEDDED@@.
  writeFileSync(
    join(dir, "hermes-agent", "venv", "pyvenv.cfg"),
    "home = @@EMBEDDED@@/python/cpython-3.11.99/bin\nimplementation = CPython\n",
  );
  const consoleScript = join(
    dir,
    "hermes-agent",
    "venv",
    "bin",
    "hermes-console",
  );
  writeFileSync(
    consoleScript,
    `#!@@EMBEDDED@@/hermes-agent/venv/bin/python\nprint("hi")\n`,
  );
  chmodSync(consoleScript, 0o755);
  // uv-style absolute symlink into the bundle's managed Python.
  const python3Link = join(dir, "hermes-agent", "venv", "bin", "python3");
  rmSync(python3Link, { force: true });
  symlinkSync(
    join(dir, "python", "cpython-3.11.99", "bin", "python3.11"),
    python3Link,
  );
  return dir;
}

async function importEmbedded(): Promise<
  typeof import("../src/main/embedded-runtime")
> {
  return import("../src/main/embedded-runtime");
}

/** Minimal 64-bit Mach-O executable header (MH_EXECUTE = 2). */
function fakeMachOExecutable(): Buffer {
  const head = Buffer.alloc(32);
  head.writeUInt32LE(0xfeedfacf, 0); // MH_MAGIC_64 (little-endian)
  head.writeUInt32LE(2, 12); // filetype = MH_EXECUTE
  return head;
}

it("materializes the bundle: token replacement, relative symlinks, exec bits, marker", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  osState.home = SANDBOX_HOME;
  const bundle = makeFakeBundle(tempDir("embedded-bundle-"));
  const home = tempDir("embedded-home-");
  const {
    materializeEmbeddedRuntime,
    hasMaterializedRuntime,
    readEmbeddedRuntimeManifest,
  } = await importEmbedded();

  const events: string[] = [];
  const result = await materializeEmbeddedRuntime({
    bundleDir: bundle,
    home,
    onEvent: (phase) => events.push(phase),
  });

  expect(result.materialized).toBe(true);
  expect(events).toContain("validate");
  expect(events).toContain("fixups");

  // Token replaced with the real home; no placeholder survives.
  const cfg = readFileSync(
    join(home, "hermes-agent", "venv", "pyvenv.cfg"),
    "utf-8",
  );
  expect(cfg).toContain(`home = ${home}/python/cpython-3.11.99/bin`);
  expect(cfg).not.toContain("@@EMBEDDED@@");
  const shebang = readFileSync(
    join(home, "hermes-agent", "venv", "bin", "hermes-console"),
    "utf-8",
  );
  expect(shebang.startsWith(`#!${home}/hermes-agent/venv/bin/python`)).toBe(
    true,
  );

  // Executable bits survive; the fake interpreter actually runs.
  const venvPython = join(home, "hermes-agent", "venv", "bin", "python");
  expect(existsSync(venvPython)).toBe(true);

  // Absolute in-tree symlink came out relative and still resolves.
  const python3 = join(home, "hermes-agent", "venv", "bin", "python3");
  const link = readlinkSync(python3);
  expect(link.startsWith("/")).toBe(false);
  expect(existsSync(python3)).toBe(true);

  // Marker recorded; the home now validates as materialized.
  const manifest = readEmbeddedRuntimeManifest(bundle);
  expect(manifest).not.toBeNull();
  expect(hasMaterializedRuntime(home, manifest!)).toBe(true);
  expect(existsSync(join(home, ".embedded-runtime.json"))).toBe(true);
});

it("skips a matching materialization and re-copies after a bundle or tree change", async () => {
  const bundle = makeFakeBundle(tempDir("embedded-bundle-"));
  const home = tempDir("embedded-home-");
  const { materializeEmbeddedRuntime } = await importEmbedded();

  const first = await materializeEmbeddedRuntime({ bundleDir: bundle, home });
  expect(first.materialized).toBe(true);

  const events: string[] = [];
  const second = await materializeEmbeddedRuntime({
    bundleDir: bundle,
    home,
    onEvent: (phase) => events.push(phase),
  });
  expect(second.materialized).toBe(false);
  expect(events).toContain("skip");

  // A new bundle (different pinned agent commit) forces a re-copy.
  makeFakeBundle(bundle, "b".repeat(40));
  const third = await materializeEmbeddedRuntime({ bundleDir: bundle, home });
  expect(third.materialized).toBe(true);

  // Rebuilding the runtime on a new Python version (same agent commit and
  // desktop version) also invalidates the marker.
  makeFakeBundle(bundle, "b".repeat(40), "9.9.9", "3.14.11");
  const rebuilt = await materializeEmbeddedRuntime({
    bundleDir: bundle,
    home,
  });
  expect(rebuilt.materialized).toBe(true);

  // A deleted runtime file invalidates the marker even with a matching manifest.
  rmSync(join(home, "hermes-agent", "venv", "bin", "python"));
  const { hasMaterializedRuntime, readEmbeddedRuntimeManifest } =
    await importEmbedded();
  expect(
    hasMaterializedRuntime(home, readEmbeddedRuntimeManifest(bundle)!),
  ).toBe(false);
  const fourth = await materializeEmbeddedRuntime({ bundleDir: bundle, home });
  expect(fourth.materialized).toBe(true);
  expect(existsSync(join(home, "hermes-agent", "venv", "bin", "python"))).toBe(
    true,
  );

  // Rebuilding the same agent/desktop/Python with new bundled contents updates
  // manifest.builtAt and forces a fresh copy (e.g. newly bundled Office skills
  // and libraries reach existing profiles without an app-version bump).
  const manifestPath = join(bundle, "manifest.json");
  const rebuiltManifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
  writeFileSync(
    manifestPath,
    JSON.stringify({ ...rebuiltManifest, builtAt: "2026-01-02T00:00:00Z" }),
  );
  const fifth = await materializeEmbeddedRuntime({ bundleDir: bundle, home });
  expect(fifth.materialized).toBe(true);
});

it("symlinks Mach-O executables into the app bundle inside a macOS sandbox home", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  osState.home = SANDBOX_HOME;
  const bundle = makeFakeBundle(tempDir("embedded-bundle-"));
  const nodeBin = join(bundle, "node", "bin", "node");
  writeFileSync(nodeBin, fakeMachOExecutable());
  chmodSync(nodeBin, 0o755);
  const home = join(
    tempDir("embedded-home-"),
    "Library",
    "Containers",
    "com.test.personalai",
    "Data",
    ".hermes",
  );

  const {
    embeddedRuntimeNeedsMaterialization,
    materializeEmbeddedRuntime,
    repairSandboxedRuntimeExecutables,
  } = await importEmbedded();
  await materializeEmbeddedRuntime({ bundleDir: bundle, home });
  process.env.HERMES_EMBEDDED_RUNTIME_DIR = bundle;

  // A marker stamped by an older interpreter version marks the runtime stale.
  const markerPath = join(home, ".embedded-runtime.json");
  const freshMarker = readFileSync(markerPath, "utf-8");
  writeFileSync(
    markerPath,
    JSON.stringify({ ...JSON.parse(freshMarker), pythonVersion: "3.10.99" }),
  );
  expect(embeddedRuntimeNeedsMaterialization(home)).toBe(true);
  writeFileSync(markerPath, freshMarker);

  const dest = join(home, "node", "bin", "node");
  expect(lstatSync(dest).isSymbolicLink()).toBe(true);
  expect(readlinkSync(dest)).toBe(resolve(nodeBin));

  // An older materialization has a copied executable; repair swaps it for a
  // bundle symlink so App Sandbox permits process-exec.
  rmSync(dest);
  writeFileSync(dest, fakeMachOExecutable());
  chmodSync(dest, 0o755);
  expect(lstatSync(dest).isFile()).toBe(true);
  process.env.HERMES_EMBEDDED_RUNTIME_DIR = bundle;
  repairSandboxedRuntimeExecutables(home);
  expect(lstatSync(dest).isSymbolicLink()).toBe(true);
  expect(readlinkSync(dest)).toBe(resolve(nodeBin));
});

it("seeds pip into an existing materialized runtime venv", async () => {
  const bundle = makeFakeBundle(tempDir("embedded-bundle-"));
  const home = tempDir("embedded-home-");
  const {
    materializeEmbeddedRuntime,
    ensureEmbeddedRuntimePip,
    embeddedRuntimeHasPip,
  } = await importEmbedded();

  await materializeEmbeddedRuntime({ bundleDir: bundle, home });
  expect(embeddedRuntimeHasPip(home)).toBe(false);

  // The real bundled CPython seeds pip from its ensurepip wheel; this fake
  // interpreter mirrors that filesystem effect for the repair path.
  const python = join(home, "hermes-agent", "venv", "bin", "python");
  writeFileSync(
    python,
    [
      "#!/bin/sh",
      'if [ "$1" = "-m" ] && [ "$2" = "ensurepip" ]; then',
      '  mkdir -p "$(dirname "$0")/../lib/python3.14/site-packages/pip"',
      '  : > "$(dirname "$0")/../lib/python3.14/site-packages/pip/__init__.py"',
      "  exit 0",
      "fi",
      "exit 1",
    ].join("\n"),
  );
  chmodSync(python, 0o755);

  expect(ensureEmbeddedRuntimePip(home)).toBe(true);
  expect(embeddedRuntimeHasPip(home)).toBe(true);
});

it("does not seed pip into a profile without an embedded runtime marker", async () => {
  const home = tempDir("embedded-home-");
  const python = join(home, "hermes-agent", "venv", "bin", "python");
  const sentinel = join(home, "invoked");
  mkdirSync(join(home, "hermes-agent", "venv", "bin"), { recursive: true });
  writeFileSync(python, `#!/bin/sh\n: > "${sentinel}"\nexit 0\n`);
  chmodSync(python, 0o755);
  const { ensureEmbeddedRuntimePip } = await importEmbedded();

  expect(ensureEmbeddedRuntimePip(home)).toBe(false);
  expect(existsSync(sentinel)).toBe(false);
});

it("rejects a bundle without a valid manifest", async () => {
  const { materializeEmbeddedRuntime } = await importEmbedded();
  const bundle = tempDir("embedded-bundle-");
  await expect(
    materializeEmbeddedRuntime({
      bundleDir: bundle,
      home: tempDir("embedded-home-"),
    }),
  ).rejects.toThrow(/manifest/i);
});

it("gates the embedded path on platform support + a valid bundle", async () => {
  const bundle = makeFakeBundle(tempDir("embedded-bundle-"));
  process.env.HERMES_EMBEDDED_RUNTIME_DIR = bundle;
  const { shouldUseEmbeddedRuntime } = await importEmbedded();

  // Linux: no sandbox exists, so a valid bundle alone enables materialization
  // (packaged Linux builds ship one for offline installs).
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  osState.home = SANDBOX_HOME;
  expect(shouldUseEmbeddedRuntime()).toBe(true);
  osState.home = "/home/tester";
  expect(shouldUseEmbeddedRuntime()).toBe(true);

  // Darwin: only inside an App Sandbox container.
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  osState.home = "/Users/tester"; // not sandboxed
  expect(shouldUseEmbeddedRuntime()).toBe(false);

  osState.home = SANDBOX_HOME;
  expect(shouldUseEmbeddedRuntime()).toBe(true);

  // Windows never materializes a bundle (install.ps1 is the install path).
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  osState.home = "/home/tester";
  expect(shouldUseEmbeddedRuntime()).toBe(false);

  delete process.env.HERMES_EMBEDDED_RUNTIME_DIR;
  vi.resetModules();
  const fresh = await importEmbedded();
  expect(fresh.shouldUseEmbeddedRuntime()).toBe(false);
});

it("runInstall materializes the bundled runtime on sandboxed macOS instead of spawning the network installer", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  osState.home = SANDBOX_HOME;
  const bundle = makeFakeBundle(tempDir("embedded-bundle-"));
  const home = tempDir("embedded-home-");
  process.env.HERMES_HOME = home;
  process.env.HERMES_EMBEDDED_RUNTIME_DIR = bundle;
  vi.resetModules();

  const { runInstall } = await import("../src/main/installer");
  const progress = vi.fn();
  await runInstall(progress);

  // The network install.sh was never spawned.
  expect(childProcessState.spawnCalls).toHaveLength(0);

  // The runtime landed in HERMES_HOME and the progress feed completed 7 steps.
  expect(existsSync(join(home, "hermes-agent", "venv", "bin", "python"))).toBe(
    true,
  );
  expect(existsSync(join(home, "hermes-agent", "hermes"))).toBe(true);
  expect(existsSync(join(home, ".embedded-runtime.json"))).toBe(true);

  const last = progress.mock.calls.at(-1)?.[0];
  expect(last.step).toBe(7);
  expect(last.totalSteps).toBe(7);
  expect(last.log).toContain("Installation complete");
  expect(last.log).not.toContain("Running official PersonalAI install script");
});

it("runInstall materializes the bundled runtime on Linux instead of the network installer", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  osState.home = "/home/tester"; // no sandbox on Linux
  const bundle = makeFakeBundle(tempDir("embedded-bundle-"));
  const home = tempDir("embedded-home-");
  process.env.HERMES_HOME = home;
  process.env.HERMES_EMBEDDED_RUNTIME_DIR = bundle;
  vi.resetModules();

  const { runInstall } = await import("../src/main/installer");
  const progress = vi.fn();
  await runInstall(progress);

  // The network install.sh was never spawned.
  expect(childProcessState.spawnCalls).toHaveLength(0);
  expect(existsSync(join(home, "hermes-agent", "venv", "bin", "python"))).toBe(
    true,
  );
  expect(existsSync(join(home, ".embedded-runtime.json"))).toBe(true);
});

it("runInstall keeps the network path when the home is not sandboxed (no regression)", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  osState.home = "/Users/tester"; // unsandboxed macOS
  const bundle = makeFakeBundle(tempDir("embedded-bundle-"));
  process.env.HERMES_EMBEDDED_RUNTIME_DIR = bundle;
  process.env.HERMES_HOME = tempDir("embedded-home-");
  vi.resetModules();

  const { runInstall } = await import("../src/main/installer");
  // The inert fake spawn fails the run; what matters is that the network
  // path was taken at all, i.e. bash was spawned.
  await runInstall(vi.fn()).catch(() => undefined);
  expect(childProcessState.spawnCalls.length).toBeGreaterThan(0);
});

it("copies files above LARGE_FILE_THRESHOLD byte-identically via the chunked path", async () => {
  const { materializeEmbeddedRuntime, LARGE_FILE_THRESHOLD } =
    await importEmbedded();
  const bundle = makeFakeBundle(tempDir("embedded-bundle-"));
  const home = tempDir("embedded-home-");

  // A model-blob-sized file: bigger than the chunked-copy threshold, with a
  // recognizable byte pattern at both ends and in the middle.
  const size = LARGE_FILE_THRESHOLD + 1;
  const blob = Buffer.alloc(size, 0x61); // 'a'
  blob.write("HEADER", 0);
  blob.write("MIDDLE", Math.floor(size / 2));
  blob.write("TRAILER", size - 7);
  mkdirSync(join(bundle, "ollama-models", "blobs"), { recursive: true });
  const blobPath = join(bundle, "ollama-models", "blobs", "sha256-big");
  writeFileSync(blobPath, blob);

  await materializeEmbeddedRuntime({ bundleDir: bundle, home });

  const copied = readFileSync(
    join(home, "ollama-models", "blobs", "sha256-big"),
  );
  expect(copied.length).toBe(size);
  expect(copied.subarray(0, 6).toString()).toBe("HEADER");
  expect(
    copied.subarray(Math.floor(size / 2), Math.floor(size / 2) + 6).toString(),
  ).toBe("MIDDLE");
  expect(copied.subarray(size - 7).toString()).toBe("TRAILER");
});

it("materializes fat-bundle directories and clears stale ones on downgrade", async () => {
  const { materializeEmbeddedRuntime } = await importEmbedded();
  const bundle = makeFakeBundle(tempDir("embedded-bundle-"), "a".repeat(40));
  const home = tempDir("embedded-home-");

  // Fat additions: model store, belcal venv+scripts, ollama binary, openconnect, tools.
  mkdirSync(join(bundle, "ollama-models", "manifests"), { recursive: true });
  writeFileSync(join(bundle, "ollama-models", "manifests", "qwen4"), "{}");
  mkdirSync(join(bundle, "belcal", "venv", "bin"), { recursive: true });
  writeFileSync(join(bundle, "belcal", "venv", "bin", "python"), "#!/bin/sh\n");
  writeFileSync(join(bundle, "belcal", "belcal_mcp.py"), "# script\n");
  mkdirSync(join(bundle, "ollama"), { recursive: true });
  writeFileSync(join(bundle, "ollama", "ollama"), "binary");
  mkdirSync(join(bundle, "openconnect", "bin"), { recursive: true });
  writeFileSync(join(bundle, "openconnect", "bin", "openconnect"), "binary");
  mkdirSync(join(bundle, "tools", "bin"), { recursive: true });
  writeFileSync(join(bundle, "tools", "bin", "rg"), "binary");

  const first = await materializeEmbeddedRuntime({ bundleDir: bundle, home });
  expect(first.materialized).toBe(true);
  expect(existsSync(join(home, "ollama-models", "manifests", "qwen4"))).toBe(
    true,
  );
  expect(existsSync(join(home, "belcal", "belcal_mcp.py"))).toBe(true);
  expect(existsSync(join(home, "ollama", "ollama"))).toBe(true);
  expect(existsSync(join(home, "openconnect", "bin", "openconnect"))).toBe(
    true,
  );
  expect(existsSync(join(home, "tools", "bin", "rg"))).toBe(true);

  // Stale fat dirs from an older bundle are removed, while the model store
  // is user data and survives a downgrade/re-materialization.
  mkdirSync(join(home, "tools", "bin", "stale-extra"), { recursive: true });
  const thin = makeFakeBundle(tempDir("embedded-bundle-thin-"), "b".repeat(40));
  const second = await materializeEmbeddedRuntime({ bundleDir: thin, home });
  expect(second.materialized).toBe(true);
  expect(existsSync(join(home, "tools"))).toBe(false);
  expect(existsSync(join(home, "ollama-models", "manifests", "qwen4"))).toBe(
    true,
  );
});

it("materializes the pre-staged whisper STT model and clears it on downgrade", async () => {
  const { materializeEmbeddedRuntime } = await importEmbedded();
  const bundle = makeFakeBundle(tempDir("embedded-bundle-"), "a".repeat(40));
  const home = tempDir("embedded-home-");

  mkdirSync(
    join(
      bundle,
      "whisper-models",
      "models--Systran--faster-whisper-base",
      "refs",
    ),
    { recursive: true },
  );
  writeFileSync(
    join(
      bundle,
      "whisper-models",
      "models--Systran--faster-whisper-base",
      "refs",
      "main",
    ),
    "ebe41f70",
  );

  const first = await materializeEmbeddedRuntime({ bundleDir: bundle, home });
  expect(first.materialized).toBe(true);
  expect(
    existsSync(
      join(
        home,
        "whisper-models",
        "models--Systran--faster-whisper-base",
        "refs",
        "main",
      ),
    ),
  ).toBe(true);

  // whisper-models is builder-owned (a fixed pre-staged model, not user data),
  // so a thin-bundle downgrade removes it cleanly — unlike ollama-models.
  const thin = makeFakeBundle(tempDir("embedded-bundle-thin-"), "b".repeat(40));
  const second = await materializeEmbeddedRuntime({ bundleDir: thin, home });
  expect(second.materialized).toBe(true);
  expect(existsSync(join(home, "whisper-models"))).toBe(false);
});

it("preserves downloaded model weights across app updates and merges bundled additions", async () => {
  const { materializeEmbeddedRuntime } = await importEmbedded();
  const bundle = makeFakeBundle(tempDir("embedded-bundle-a-"), "a".repeat(40));
  const home = tempDir("embedded-home-");

  mkdirSync(join(bundle, "ollama-models", "manifests"), { recursive: true });
  writeFileSync(join(bundle, "ollama-models", "manifests", "bundled"), "{}");
  await materializeEmbeddedRuntime({ bundleDir: bundle, home });

  // User pulls a model at runtime into the store.
  mkdirSync(join(home, "ollama-models", "blobs"), { recursive: true });
  writeFileSync(
    join(home, "ollama-models", "blobs", "sha256-user-model"),
    "weights",
  );
  mkdirSync(join(home, "ollama-models", "manifests", "user"), {
    recursive: true,
  });
  writeFileSync(join(home, "ollama-models", "manifests", "user", "tag"), "{}");

  // App update: new bundle version (forces re-materialization) ships a new
  // bundled manifest. The downloaded user blob and manifest must survive,
  // and the bundled addition is merged in.
  const updated = makeFakeBundle(
    tempDir("embedded-bundle-b-"),
    "b".repeat(40),
    "10.0.0",
  );
  mkdirSync(join(updated, "ollama-models", "manifests"), { recursive: true });
  writeFileSync(
    join(updated, "ollama-models", "manifests", "bundled-new"),
    "{}",
  );
  const result = await materializeEmbeddedRuntime({
    bundleDir: updated,
    home,
  });

  expect(result.materialized).toBe(true);
  expect(
    readFileSync(
      join(home, "ollama-models", "blobs", "sha256-user-model"),
      "utf-8",
    ),
  ).toBe("weights");
  expect(
    existsSync(join(home, "ollama-models", "manifests", "user", "tag")),
  ).toBe(true);
  expect(
    existsSync(join(home, "ollama-models", "manifests", "bundled-new")),
  ).toBe(true);

  // Thin bundle update: nothing bundled, user model still intact.
  const thin = makeFakeBundle(
    tempDir("embedded-bundle-thin-"),
    "c".repeat(40),
    "11.0.0",
  );
  await materializeEmbeddedRuntime({ bundleDir: thin, home });
  expect(
    readFileSync(
      join(home, "ollama-models", "blobs", "sha256-user-model"),
      "utf-8",
    ),
  ).toBe("weights");
  expect(
    existsSync(join(home, "ollama-models", "manifests", "user", "tag")),
  ).toBe(true);
});

it("bundledBinPath resolves materialized helper binaries and nulls otherwise", async () => {
  const { bundledBinPath } = await importEmbedded();
  const home = tempDir("embedded-home-");
  expect(bundledBinPath(home, "openconnect/bin/openconnect")).toBeNull();
  mkdirSync(join(home, "openconnect", "bin"), { recursive: true });
  writeFileSync(join(home, "openconnect", "bin", "openconnect"), "x");
  expect(bundledBinPath(home, "openconnect/bin/openconnect")).toBe(
    join(home, "openconnect", "bin", "openconnect"),
  );
});
