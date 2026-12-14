// @lat: [[embedded-runtime#Bundled agent runtime]]
//
// The Mac App Store build runs sandboxed: the upstream install.sh cannot
// bootstrap a runtime inside the container (its uv-managed Python lands
// outside the sandbox, SSH cloning has no keys, /usr/local is read-only),
// so it stalls at "uv installer reported success but binary not found".
// Variant A fixes this by shipping a prebuilt PersonalAI runtime inside the
// app bundle (Contents/Resources/embedded-runtime). On first launch the
// sandboxed app copies that tree into HERMES_HOME, replacing build-machine
// absolute paths with a placeholder token that this module resolves to the
// real home directory at copy time.
//
// The Linux packaged build ships the same tree for the same reason on
// locked-down/offline machines: the installer cannot be trusted to reach
// PyPI, npm and GitHub, so a fresh profile materializes the bundle instead
// (resources/embedded-runtime next to app.asar). Unlike macOS there is no
// sandbox requirement, so the gate is simply "platform supports it + a valid
// manifest is present".
//
// Bundle layout (produced by scripts/build-embedded-runtime.sh on macOS and
// scripts/build-embedded-runtime-linux.sh on Linux):
//   embedded-runtime/
//     manifest.json          — schema, pinned agent commit, versions
//     python/…              — uv-managed CPython 3.14 (agent core deps require >=3.14)
//     node/…                — Hermes-managed Node (same major as install.sh)
//     hermes-agent/          — pinned clone + venv/ + node_modules/
//     belcal/               — belcal_mcp.py + mail_mcp.py + venv/ (fat build)
//     ollama/               — Ollama server binaries (fat build)
//     ollama-models/         — OLLAMA_MODELS store, model pulled at build time
//     openconnect/           — bin/openconnect + lib/ dylib closure (fat build)
//     tools/                — bin/rg + bin/ffmpeg (fat build, brew-sourced)
//     playwright-browsers/   — chromium for agent browser automation
//
// The builder rewrites every occurrence of the bundle's own root path in
// text files to EMBEDDED_PATH_TOKEN and converts in-tree absolute symlinks
// to relative ones, so the tree is relocatable. Copying it verbatim into
// HERMES_HOME and substituting the token keeps the layout identical to what
// a network install would produce (HERMES_HOME/{hermes-agent,python,node}).

import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "fs";
import { spawnSync } from "child_process";
import { dirname, join, relative } from "path";
import { homedir } from "os";
import { app } from "electron";

/** Placeholder the builder leaves in place of the bundle's absolute root path.
 *  Materialization replaces it with the user's HERMES_HOME. */
export const EMBEDDED_PATH_TOKEN = "@@EMBEDDED@@";

export const EMBEDDED_RUNTIME_SCHEMA = 1;

export interface EmbeddedRuntimeManifest {
  schema: number;
  agentCommit: string;
  desktopVersion: string;
  pythonVersion: string;
  nodeVersion: string;
  builtAt: string;
  /** Fat-build extras (absent on thin bundles): */
  ollamaVersion?: string;
  /** Model tag pulled into ollama-models/ at build time, null when absent. */
  ollamaModel?: string | null;
  hasBelcal?: boolean;
  hasOpenconnect?: boolean;
}

/** A materialized runtime recorded in HERMES_HOME/.embedded-runtime.json. */
export interface EmbeddedRuntimeMarker {
  schema: number;
  agentCommit: string;
  desktopVersion: string;
  materializedAt: string;
}

/** Files copied per event-loop yield during materialization. Keeps the main
 *  process responsive while a ~1 GB tree is copied on first launch. */
const COPY_YIELD_BATCH = 256;

/** Throttle window (ms) for copy-progress events. */
const PROGRESS_THROTTLE_MS = 400;

/** Top-level bundle directories the builder owns. Stale copies are removed
 *  before re-materialization so a fat→thin bundle downgrade leaves no orphans
 *  behind. User data (config.yaml, sessions, …) lives outside these names. */
const BUILDER_OWNED_DIRS = [
  "hermes-agent",
  "python",
  "node",
  "belcal",
  "ollama",
  "ollama-models",
  "openconnect",
  "tools",
  "playwright-browsers",
];

interface CopyCounters {
  files: number;
  bytes: number;
}

interface CopyContext {
  /** Absolute root the tree is copied into (HERMES_HOME). Token replacement
   *  target: the builder tokenized the bundle root, so bundle root ↔ home. */
  homeRoot: string;
  /** Absolute bundle root being copied. In-tree absolute symlinks are
   *  re-relativized against this. */
  srcRoot: string;
  counters: CopyCounters;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Candidate directory holding the bundled runtime. Packaged apps read it
 *  from Contents/Resources; development reads the repo's resources/ folder.
 *  HERMES_EMBEDDED_RUNTIME_DIR overrides both (used by tests and by anyone
 *  experimenting with a hand-built bundle). */
export function embeddedRuntimeDir(): string {
  const override = process.env.HERMES_EMBEDDED_RUNTIME_DIR?.trim();
  if (override) return override;
  if (app?.isPackaged) {
    const resources = process.resourcesPath;
    if (resources) return join(resources, "embedded-runtime");
  }
  const appPath = app?.getAppPath?.();
  return join(appPath ?? process.cwd(), "resources", "embedded-runtime");
}

/** Path to a bundled helper binary inside the materialized profile — e.g.
 *  bundledBinPath(home, "openconnect/bin/openconnect") or
 *  bundledBinPath(home, "tools/bin/rg"). Returns null when the bundle does
 *  not carry it (thin bundle, skipped build step, or not yet materialized). */
export function bundledBinPath(home: string, rel: string): string | null {
  const p = join(home, rel);
  return existsSync(p) ? p : null;
}

/** Parse + validate the bundle manifest. Returns null when the bundle is
 *  missing, unreadable, or not a runtime this app version understands. */
export function readEmbeddedRuntimeManifest(
  dir: string,
): EmbeddedRuntimeManifest | null {
  try {
    const parsed = JSON.parse(
      readFileSync(join(dir, "manifest.json"), "utf-8"),
    ) as Partial<EmbeddedRuntimeManifest> | null;
    if (!parsed || parsed.schema !== EMBEDDED_RUNTIME_SCHEMA) return null;
    if (
      typeof parsed.agentCommit !== "string" ||
      !/^[a-f0-9]{7,64}$/i.test(parsed.agentCommit)
    ) {
      return null;
    }
    return parsed as EmbeddedRuntimeManifest;
  } catch {
    return null;
  }
}

/** True when `home` lives inside a macOS App Sandbox container. Under MAS
 *  the app's homedir() is …/Library/Containers/<id>/Data, which is also
 *  where HERMES_HOME resolves — the signal that the network install path
 *  cannot work and the bundled runtime must be used instead. */
export function isSandboxedHome(home: string): boolean {
  return /(^|[/\\])Library[/\\]Containers[/\\]/.test(home);
}

/** Platforms whose packaged builds can ship and materialize a bundle. macOS
 *  still requires a sandboxed home (an unsandboxed Mac keeps the verified
 *  network installer); Linux has no sandbox, so a valid bundle alone is
 *  enough and makes fresh installs fully offline. */
export function embeddedRuntimePlatformSupported(): boolean {
  if (process.platform === "darwin") return isSandboxedHome(homedir());
  return process.platform === "linux";
}

/** Decide whether runInstall should materialize the bundled runtime instead
 *  of executing the network install.sh. darwin: sandboxed home only. linux:
 *  any home. Both additionally require a valid bundle manifest. The caller
 *  also requires that no working installation already exists (see
 *  installer.ts runInstall). */
export function shouldUseEmbeddedRuntime(): boolean {
  if (!embeddedRuntimePlatformSupported()) return false;
  const dir = embeddedRuntimeDir();
  return Boolean(dir && readEmbeddedRuntimeManifest(dir));
}

function markerFile(home: string): string {
  return join(home, ".embedded-runtime.json");
}

function readMarker(home: string): EmbeddedRuntimeMarker | null {
  try {
    const parsed = JSON.parse(
      readFileSync(markerFile(home), "utf-8"),
    ) as Partial<EmbeddedRuntimeMarker> | null;
    if (
      !parsed ||
      parsed.schema !== EMBEDDED_RUNTIME_SCHEMA ||
      typeof parsed.agentCommit !== "string" ||
      typeof parsed.desktopVersion !== "string"
    ) {
      return null;
    }
    return parsed as EmbeddedRuntimeMarker;
  } catch {
    return null;
  }
}

/** True when a previous materialization matches `manifest` and its critical
 *  paths still exist. The venv python check follows the relative symlink
 *  chain into home/python, so a deleted or half-copied tree fails here and
 *  triggers a re-copy on the next launch. */
export function hasMaterializedRuntime(
  home: string,
  manifest: EmbeddedRuntimeManifest,
): boolean {
  const marker = readMarker(home);
  if (
    !marker ||
    marker.agentCommit !== manifest.agentCommit ||
    marker.desktopVersion !== manifest.desktopVersion
  ) {
    return false;
  }
  return (
    existsSync(join(home, "hermes-agent", "hermes")) &&
    existsSync(join(home, "hermes-agent", "venv", "bin", "python"))
  );
}

function writeMarker(home: string, manifest: EmbeddedRuntimeManifest): void {
  const marker: EmbeddedRuntimeMarker = {
    schema: EMBEDDED_RUNTIME_SCHEMA,
    agentCommit: manifest.agentCommit,
    desktopVersion: manifest.desktopVersion,
    materializedAt: new Date().toISOString(),
  };
  writeFileSync(markerFile(home), JSON.stringify(marker, null, 2), "utf-8");
}

/** Map an in-tree absolute symlink target to a relative one so the link
 *  survives being copied to a different root. Targets outside the bundle
 *  are returned unchanged (they reference the host system, not the tree). */
function relativizeLinkTarget(
  target: string,
  linkDestPath: string,
  srcRoot: string,
  homeRoot: string,
): string {
  if (!target.startsWith("/")) return target;
  if (target !== srcRoot && !target.startsWith(srcRoot + "/")) {
    // Points outside the bundle (e.g. into the build machine's system
    // tree) — not ours to rewrite; the builder keeps such links out.
    return target;
  }
  // The bundle root maps onto homeRoot at copy time and the layout below
  // the root is identical, so the relative link from the destination
  // directory to the destination target is the same string the builder
  // would produce in-tree.
  const destTarget = homeRoot + target.slice(srcRoot.length);
  return relative(dirname(linkDestPath), destTarget) || ".";
}

/** Files larger than this are copied with a chunked raw pass instead of the
 *  read-into-memory token scan. Ollama model blobs (GBs each) must never be
 *  buffered whole; tokenized files are small text (shebangs, pyvenv.cfg). */
export const LARGE_FILE_THRESHOLD = 64 * 1024 * 1024;

/** Chunked raw file copy — never holds more than one buffer in memory.
 *  Used for files above LARGE_FILE_THRESHOLD (model blobs), which are
 *  binary and cannot contain the path token in any meaningful way. */
function copyFileChunked(src: string, dest: string): void {
  const inFd = openSync(src, "r");
  try {
    const outFd = openSync(dest, "w");
    try {
      const buf = Buffer.allocUnsafe(16 * 1024 * 1024);
      for (;;) {
        const got = readSync(inFd, buf, 0, buf.length, null);
        if (got <= 0) break;
        let written = 0;
        while (written < got) {
          written += writeSync(outFd, buf, written, got - written, null);
        }
      }
    } finally {
      closeSync(outFd);
    }
  } finally {
    closeSync(inFd);
  }
  try {
    chmodSync(dest, statSync(src).mode & 0o777);
  } catch {
    /* best effort */
  }
}

function copyFileSyncTokenized(
  src: string,
  dest: string,
  ctx: CopyContext,
): void {
  let size = 0;
  try {
    size = statSync(src).size;
  } catch {
    /* size unknown — fall through to the read path */
  }
  let out: Buffer;
  if (size > LARGE_FILE_THRESHOLD) {
    copyFileChunked(src, dest);
    out = Buffer.alloc(0); // bytes counted from size below
  } else {
    const data = readFileSync(src);
    let replaced = data;
    const tokenIndex = data.indexOf(EMBEDDED_PATH_TOKEN);
    if (tokenIndex !== -1) {
      // Only files the builder tokenized contain the placeholder, and those
      // are UTF-8 text (shebangs, pyvenv.cfg, .pth, editable finders, …).
      replaced = Buffer.from(
        data.toString("utf-8").split(EMBEDDED_PATH_TOKEN).join(ctx.homeRoot),
        "utf-8",
      );
    }
    writeFileSync(dest, replaced);
    try {
      chmodSync(dest, statSync(src).mode & 0o777);
    } catch {
      /* best effort — mode preservation is cosmetic on failure */
    }
    out = replaced;
  }
  ctx.counters.files += 1;
  ctx.counters.bytes += size > LARGE_FILE_THRESHOLD ? size : out.length;
}

async function copyTree(
  src: string,
  dest: string,
  ctx: CopyContext,
): Promise<void> {
  mkdirSync(dest, { recursive: true });
  const entries = readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    const s = join(src, entry.name);
    const d = join(dest, entry.name);
    if (entry.isSymbolicLink()) {
      const target = readlinkSync(s);
      mkdirSync(dirname(d), { recursive: true });
      try {
        symlinkSync(relativizeLinkTarget(target, d, ctx.srcRoot, ctx.homeRoot), d);
      } catch (err) {
        // A repeated/concurrent copy over the same tree already created this
        // entry (e.g. venv lib64 -> lib). Skip instead of failing the install.
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
    } else if (entry.isDirectory()) {
      await copyTree(s, d, ctx);
    } else if (entry.isFile()) {
      copyFileSyncTokenized(s, d, ctx);
    }
    if (ctx.counters.files > 0 && ctx.counters.files % COPY_YIELD_BATCH === 0) {
      await yieldToEventLoop();
    }
  }
}

/** APFS clonefile copy: `cp -c -R` turns a multi-GB model-store copy into an
 *  instant copy-on-write clone when source and destination share a volume
 *  (they do inside one APFS container). Returns false on any failure (older
 *  filesystem, cp without clonefile support) so the caller can fall back to
 *  the chunked copy. */
function cloneTreeWithClonefile(src: string, dest: string): boolean {
  try {
    mkdirSync(dest, { recursive: true });
    const res = spawnSync("cp", ["-c", "-R", `${src}/.`, dest], {
      stdio: "ignore",
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

export interface MaterializeOptions {
  bundleDir: string;
  home: string;
  /** Called with a phase name ("validate", "copy", "fixups", "skip") and a
   *  human-readable detail line. installer.ts maps phases to install steps. */
  onEvent?: (phase: string, detail: string) => void;
}

export interface MaterializeResult {
  /** False when a matching materialization already existed and nothing was
   *  copied. */
  materialized: boolean;
  manifest: EmbeddedRuntimeManifest;
}

/** Copy the bundled runtime into `home`, replacing the placeholder token
 *  with the real home path. Idempotent: skips when the marker matches the
 *  bundle manifest and the critical paths exist; re-copies otherwise
 *  (app/bundle update, interrupted earlier copy, deleted files). */
/** One in-flight materialization per home, keyed by the target directory. */
const materializationsInFlight = new Map<string, Promise<MaterializeResult>>();

export async function materializeEmbeddedRuntime(
  opts: MaterializeOptions,
): Promise<MaterializeResult> {
  // React StrictMode (dev) and Fast-Refresh remounts can start two installs
  // concurrently; without serialization both race the wipe+copy pass and the
  // loser hits EEXIST on symlinks the winner already created (venv lib64).
  const running = materializationsInFlight.get(opts.home);
  if (running) return running;
  const done = materializeEmbeddedRuntimeImpl(opts);
  materializationsInFlight.set(opts.home, done);
  try {
    return await done;
  } finally {
    materializationsInFlight.delete(opts.home);
  }
}

async function materializeEmbeddedRuntimeImpl(
  opts: MaterializeOptions,
): Promise<MaterializeResult> {
  const manifest = readEmbeddedRuntimeManifest(opts.bundleDir);
  if (!manifest) {
    throw new Error(
      "Bundled PersonalAI runtime is missing or invalid (manifest.json).",
    );
  }
  opts.onEvent?.(
    "validate",
    `Bundled runtime found: agent ${manifest.agentCommit.slice(0, 12)}, Python ${manifest.pythonVersion}, Node ${manifest.nodeVersion}.`,
  );

  if (hasMaterializedRuntime(opts.home, manifest)) {
    opts.onEvent?.("skip", "Runtime already materialized in this profile.");
    return { materialized: false, manifest };
  }

  const home = opts.home;
  mkdirSync(home, { recursive: true });

  // Replace this app's previous footprint. Only the directories the builder
  // owns are removed; user data (config.yaml, sessions, …) is untouched.
  for (const name of BUILDER_OWNED_DIRS) {
    const existing = join(home, name);
    if (existsSync(existing))
      rmSync(existing, { recursive: true, force: true });
  }

  const entries = readdirSync(opts.bundleDir, { withFileTypes: true });
  const ctx: CopyContext = {
    homeRoot: home,
    srcRoot: opts.bundleDir,
    counters: { files: 0, bytes: 0 },
  };

  let lastProgress = 0;
  for (const entry of entries) {
    if (entry.name === "manifest.json") continue;
    const src = join(opts.bundleDir, entry.name);
    const dest = join(home, entry.name);
    if (entry.name === "ollama-models" && process.platform === "darwin") {
      if (cloneTreeWithClonefile(src, dest)) {
        opts.onEvent?.("copy", `Cloned ${entry.name} via APFS clonefile.`);
        await yieldToEventLoop();
        continue;
      }
      // Fall through to the chunked copy when clonefile is unavailable.
    }
    await copyTree(src, dest, ctx);
    const now = Date.now();
    if (now - lastProgress >= PROGRESS_THROTTLE_MS) {
      lastProgress = now;
      opts.onEvent?.(
        "copy",
        `Copied ${entry.name} (${ctx.counters.files.toLocaleString("en-US")} files, ${(ctx.counters.bytes / (1024 * 1024)).toFixed(0)} MB).`,
      );
      await yieldToEventLoop();
    }
  }

  writeMarker(home, manifest);
  opts.onEvent?.(
    "fixups",
    `Runtime materialized: ${ctx.counters.files.toLocaleString("en-US")} files, ${(ctx.counters.bytes / (1024 * 1024)).toFixed(0)} MB.`,
  );
  return { materialized: true, manifest };
}
