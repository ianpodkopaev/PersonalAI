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
//     whisper-models/        — pre-staged Hugging Face cache for local STT (fat build)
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
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "fs";
import { spawnSync } from "child_process";
import { dirname, join, relative, resolve } from "path";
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
  /** Whisper STT model size pre-staged into whisper-models/, null when absent. */
  whisperModel?: string | null;
  hasBelcal?: boolean;
  hasOpenconnect?: boolean;
}

/** A materialized runtime recorded in HERMES_HOME/.embedded-runtime.json. */
export interface EmbeddedRuntimeMarker {
  schema: number;
  agentCommit: string;
  desktopVersion: string;
  /** Interpreter version of the copied tree; invalidates stale 3.11 copies
   *  after a runtime rebuild even when agent commit/desktop version match. */
  pythonVersion?: string;
  /** Manifest build stamp; invalidates a materialization when the same
   *  pinned agent/version is rebuilt with new bundled libraries or skills. */
  builtAt?: string;
  materializedAt: string;
}

/** Files copied per event-loop yield during materialization. Keeps the main
 *  process responsive while a ~1 GB tree is copied on first launch. */
const COPY_YIELD_BATCH = 256;

/** Throttle window (ms) for copy-progress events. */
const PROGRESS_THROTTLE_MS = 400;

/** Top-level bundle directories the builder owns. Stale copies are removed
 *  before re-materialization so a fat→thin bundle downgrade leaves no orphans
 *  behind. User data (config.yaml, sessions, …) lives outside these names.
 *
 *  `ollama-models` is deliberately NOT listed: models downloaded at runtime
 *  can be tens of GB and must survive app updates / re-materialization. A fat
 *  bundle that ships a model store merges it into the existing store during
 *  the copy pass instead of replacing it. `whisper-models` IS listed: it is a
 *  fixed pre-staged STT model (build content, not user data), so a fat→thin
 *  downgrade should remove it cleanly. */
const BUILDER_OWNED_DIRS = [
  "hermes-agent",
  "python",
  "node",
  "belcal",
  "ollama",
  "openconnect",
  "tools",
  "playwright-browsers",
  "whisper-models",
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
    marker.desktopVersion !== manifest.desktopVersion ||
    marker.pythonVersion !== manifest.pythonVersion ||
    marker.builtAt !== manifest.builtAt
  ) {
    return false;
  }
  return (
    existsSync(join(home, "hermes-agent", "hermes")) &&
    existsSync(join(home, "hermes-agent", "venv", "bin", "python"))
  );
}

/** True when a profile has an embedded-runtime marker from an older bundle
 *  (e.g. Python 3.11 vs the new 3.14 runtime) and must be re-materialized
 *  before its interpreter or gateway can be trusted. */
export function embeddedRuntimeNeedsMaterialization(home: string): boolean {
  if (process.platform !== "darwin" || !isSandboxedHome(home)) return false;
  const dir = embeddedRuntimeDir();
  if (!dir) return false;
  const manifest = readEmbeddedRuntimeManifest(dir);
  if (!manifest) return false;
  if (!readMarker(home)) return false;
  return !hasMaterializedRuntime(home, manifest);
}

function writeMarker(home: string, manifest: EmbeddedRuntimeManifest): void {
  const marker: EmbeddedRuntimeMarker = {
    schema: EMBEDDED_RUNTIME_SCHEMA,
    agentCommit: manifest.agentCommit,
    desktopVersion: manifest.desktopVersion,
    pythonVersion: manifest.pythonVersion,
    builtAt: manifest.builtAt,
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

/** True when `path` is a Mach-O executable (filetype MH_EXECUTE = 2). */
function isMachOExecutable(path: string): boolean {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const head = Buffer.alloc(32);
    if (readSync(fd, head, 0, head.length, 0) < 28) return false;
    const magicLE = head.readUInt32LE(0);
    const magicBE = head.readUInt32BE(0);
    if (magicLE === 0xfeedfacf || magicLE === 0xfeedface) {
      return head.readUInt32LE(12) === 2;
    }
    if (magicBE === 0xfeedfacf || magicBE === 0xfeedface) {
      return head.readUInt32BE(12) === 2;
    }
    // Universal/fat binary: walk arch entries and check each slice's filetype.
    const fat64 = magicBE === 0xcafebabf;
    if (magicBE === 0xcafebabe || fat64) {
      const nArch = head.readUInt32BE(4);
      const entrySize = fat64 ? 32 : 20;
      const headerSize = 8 + nArch * entrySize;
      if (nArch === 0 || headerSize > 1024 * 1024) return false;
      const table = Buffer.alloc(headerSize);
      if (readSync(fd, table, 0, headerSize, 0) < headerSize) return false;
      for (let i = 0; i < nArch; i += 1) {
        const base = 8 + i * entrySize;
        const offset = fat64
          ? Number(table.readBigUInt64BE(base + 8))
          : table.readUInt32BE(base + 8);
        const slice = Buffer.alloc(16);
        if (readSync(fd, slice, 0, slice.length, offset) < slice.length) {
          continue;
        }
        const sliceMagic = slice.readUInt32LE(0);
        if (
          (sliceMagic === 0xfeedfacf || sliceMagic === 0xfeedface) &&
          slice.readUInt32LE(12) === 2
        ) {
          return true;
        }
      }
    }
  } catch {
    /* unreadable — not a Mach-O */
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* best effort */
      }
    }
  }
  return false;
}

/** App Sandbox only allows process-exec of binaries inside the signed app
 *  bundle and system paths. A copied interpreter/tool in the container is
 *  denied (`spawn EPERM`), so on sandboxed macOS materialization keeps
 *  Mach-O executables in the bundle and symlinks the container path to the
 *  bundle copy. The symlink resolves to the bundle vnode for sandbox checks
 *  while the writable data/scripts stay in HERMES_HOME. */
function shouldMirrorExecutableToBundle(homeRoot: string): boolean {
  return process.platform === "darwin" && isSandboxedHome(homeRoot);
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
  if (shouldMirrorExecutableToBundle(ctx.homeRoot) && isMachOExecutable(src)) {
    mkdirSync(dirname(dest), { recursive: true });
    symlinkSync(resolve(src), dest);
    ctx.counters.files += 1;
    ctx.counters.bytes += size;
    return;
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
        symlinkSync(
          relativizeLinkTarget(target, d, ctx.srcRoot, ctx.homeRoot),
          d,
        );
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

/** Replace copied Mach-O executables in an older materialization with
 *  symlinks into the app bundle (see shouldMirrorExecutableToBundle). Cheap
 *  no-op once the bundled node binary is already a symlink to the bundle. */
export function repairSandboxedRuntimeExecutables(home: string): void {
  if (process.platform !== "darwin" || !isSandboxedHome(home)) return;
  const bundleDir = embeddedRuntimeDir();
  if (!bundleDir || !readEmbeddedRuntimeManifest(bundleDir)) return;
  const probeRel = join("node", "bin", "node");
  const probe = join(home, probeRel);
  const bundleProbe = join(bundleDir, probeRel);
  if (!existsSync(probe) || !existsSync(bundleProbe)) return;
  try {
    if (resolve(readlinkSync(probe)) === resolve(bundleProbe)) return;
  } catch {
    /* regular file from an older copy — repair below */
  }

  const walk = (rel: string): void => {
    const srcDir = join(bundleDir, rel);
    const destDir = join(home, rel);
    if (!existsSync(srcDir) || !existsSync(destDir)) return;
    let entries;
    try {
      entries = readdirSync(srcDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const src = join(srcDir, entry.name);
      const dest = join(destDir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(join(rel, entry.name));
        continue;
      }
      if (!entry.isFile() || !isMachOExecutable(src)) continue;
      let destExists = false;
      try {
        destExists = lstatSync(dest).isFile();
      } catch {
        /* missing — nothing to repair */
      }
      if (!destExists) continue;
      try {
        unlinkSync(dest);
        symlinkSync(resolve(src), dest);
      } catch (err) {
        console.warn(
          `[embedded-runtime] failed to link ${dest} -> ${src}:`,
          err,
        );
      }
    }
  };

  for (const name of BUILDER_OWNED_DIRS) {
    if (existsSync(join(home, name)) && existsSync(join(bundleDir, name))) {
      walk(name);
    }
  }
}

/** True when the materialized agent venv has pip's import package. */
export function embeddedRuntimeHasPip(home: string): boolean {
  const libDir = join(home, "hermes-agent", "venv", "lib");
  try {
    for (const entry of readdirSync(libDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith("python")) continue;
      if (
        existsSync(
          join(libDir, entry.name, "site-packages", "pip", "__init__.py"),
        )
      ) {
        return true;
      }
    }
  } catch {
    /* venv/lib missing */
  }
  return false;
}

/** Seed pip into an older materialized runtime whose agent venv lacks it.
 *  The builders now seed pip from CPython's bundled ensurepip wheel; this
 *  heals profiles materialized by earlier bundles without re-copying the
 *  tree. Best-effort: a failure is logged and the runtime still starts. */
export function ensureEmbeddedRuntimePip(home: string): boolean {
  if (!existsSync(markerFile(home))) return false;
  const python = join(home, "hermes-agent", "venv", "bin", "python");
  if (!existsSync(python)) return false;
  if (embeddedRuntimeHasPip(home)) return true;
  const res = spawnSync(python, ["-m", "ensurepip", "--upgrade"], {
    cwd: join(home, "hermes-agent"),
    encoding: "utf-8",
    timeout: 60_000,
  });
  if (res.error || res.status !== 0) {
    const detail =
      res.error?.message ||
      (res.stderr || "").trim().slice(0, 200) ||
      `exit ${res.status}`;
    console.warn(
      `[embedded-runtime] failed to seed pip into ${python}: ${detail}`,
    );
    return false;
  }
  if (!embeddedRuntimeHasPip(home)) {
    console.warn(
      `[embedded-runtime] ensurepip completed but pip is still missing from ${python}`,
    );
    return false;
  }
  return true;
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
